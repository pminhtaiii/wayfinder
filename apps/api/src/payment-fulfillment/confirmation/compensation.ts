import { HttpStatus } from '@nestjs/common';
import { BookingFailureReason, PaymentStatus } from '@prisma/client';
import type { TransactionEventContext } from '@/domain-events';
import { enforceTransition } from '@/payment/payment-state-machine';
import type { CancelOrderOutcome, OrderSnapshotOutcome } from '../ports';
import { isOrder, mapPassengerEnrichment } from './completion';
import { ConfirmationServices, Confirmation, describeError, isOwnershipLost } from './types';

function readOrderId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if ('id' in value && typeof value.id === 'string' && value.id.trim().length > 0) {
    return value.id;
  }
  if (!('data' in value) || typeof value.data !== 'object' || value.data === null) {
    return undefined;
  }
  return 'id' in value.data && typeof value.data.id === 'string' && value.data.id.trim().length > 0
    ? value.data.id
    : undefined;
}

function isCancellationConfirmed(outcome: CancelOrderOutcome): boolean {
  if (!outcome.success) {
    return false;
  }
  if (outcome.status === undefined) {
    return true;
  }
  const upper = outcome.status.toUpperCase();
  return upper === 'CANCELLED' || upper === 'CONFIRMED' || upper === 'CANCELED';
}

type Recovery = { kind: 'capture'; bookingId: string } | { kind: 'background' };

type Result =
  | { kind: 'unconfirmed' }
  | {
      kind: 'succeeded';
      response: {
        success: true;
        paymentId: string;
        status: string;
        bookingReference: string;
        duffelOrderId: string;
      };
    }
  | { kind: 'failure'; bookingStatus: string };

function orderData(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'data' in value
    ? value.data || value
    : value;
}

async function cancelOrder(
  services: ConfirmationServices,
  request: Confirmation,
  orderId: string,
): Promise<boolean> {
  try {
    const outcome = await services.fulfillmentGateway.cancelOrder(orderId, request.control);
    if (isCancellationConfirmed(outcome)) return true;
    services.logger.error('Fulfillment order cancellation is not confirmed');
  } catch (error) {
    if (isOwnershipLost(error)) throw error;
    services.logger.error(
      `Fulfillment order cancellation failed during compensation: ${describeError(error).message}`,
    );
  }
  return false;
}

export async function compensate(
  services: ConfirmationServices,
  request: Confirmation,
  hold: 'authorized' | 'voided',
  recovery: Recovery,
): Promise<Result> {
  const { payment, control, ownership } = request;
  const { prisma, logger, paymentGateway, fulfillmentGateway, idempotency } = services;
  const readEvent = () =>
    prisma.paymentEvent.findFirst({
      where: { paymentId: payment.id, eventType: 'duffel_order_created' },
      orderBy: { createdAt: 'desc' },
    });
  const event = await readEvent();
  const rawOrder = event?.metadata;
  const orderId = readOrderId(rawOrder);
  if (event && (!orderId || !(await cancelOrder(services, request, orderId)))) {
    if (!orderId) logger.error(`Invalid order evidence for payment ${payment.id}`);
    return { kind: 'unconfirmed' };
  }

  // Preserve the inline capture retry. Background recovery only releases an active hold.
  if (recovery.kind === 'capture' || hold === 'authorized') {
    try {
      await paymentGateway.voidHold(payment.stripePaymentIntentId, control);
    } catch (error) {
      if (isOwnershipLost(error)) throw error;
      logger.error(
        `Payment gateway voidHold failed during compensation: ${describeError(error).message}`,
      );
    }
  }

  const where = { id: payment.bookingIntentId };
  const loadIntent = () =>
    prisma.bookingIntent.findUnique({
      where,
      include: { passengers: true, user: true },
    });
  const backgroundIntent = recovery.kind === 'background' ? await loadIntent() : undefined;
  const intent =
    recovery.kind === 'capture'
      ? await prisma.bookingIntent.findUnique({ where })
      : backgroundIntent;
  const nextBookingStatus =
    (intent?.paymentAttemptCount ?? 0) < 2 ? 'AWAITING_PAYMENT' : 'CANCELLED';
  const bookingId =
    recovery.kind === 'capture'
      ? recovery.bookingId
      : (await prisma.booking.findFirst({ where: { paymentId: payment.id } }))?.id;
  let snapshot: OrderSnapshotOutcome | undefined;
  if (bookingId && orderId && rawOrder) {
    try {
      const fullIntent = recovery.kind === 'capture' ? await loadIntent() : backgroundIntent;
      const order = orderData(rawOrder);
      if (isOrder(order)) {
        snapshot = await fulfillmentGateway.retrieveOrderSnapshot(
          orderId,
          order,
          mapPassengerEnrichment(fullIntent?.passengers),
          fullIntent?.user?.email || '',
          control,
        );
      }
    } catch (error) {
      if (isOwnershipLost(error)) throw error;
      logger.warn(`Failed to recover order snapshots: ${describeError(error).message}`);
    }
  }

  await idempotency.assertOwned(ownership);
  const result = await recordCompensation(
    services,
    request,
    nextBookingStatus,
    bookingId,
    recovery.kind === 'capture'
      ? BookingFailureReason.CAPTURE_FAILED
      : BookingFailureReason.SYSTEM_ERROR,
    snapshot,
  );
  if (!result.compensationAborted)
    return { kind: 'failure', bookingStatus: result.resolvedBookingStatus };

  const latestOrder = orderData(
    recovery.kind === 'capture' ? (await readEvent())?.metadata : rawOrder,
  );
  const order = isOrder(latestOrder) ? latestOrder : undefined;
  const response = {
    success: true as const,
    paymentId: payment.id,
    status: 'SUCCEEDED',
    bookingReference: order?.bookingReference || order?.booking_reference || '',
    duffelOrderId: order?.id || '',
  };
  await idempotency.completeSagaKeyAtomic(ownership, HttpStatus.OK, response);
  return { kind: 'succeeded', response };
}

async function recordCompensation(
  services: ConfirmationServices,
  request: Confirmation,
  nextBookingStatus: 'AWAITING_PAYMENT' | 'CANCELLED',
  bookingId: string | undefined,
  reason: BookingFailureReason,
  snapshot?: OrderSnapshotOutcome,
): Promise<{ compensationAborted: boolean; resolvedBookingStatus: string }> {
  const { payment, userId } = request;
  const paymentId = payment.id;
  let compensationAborted = false;
  let resolvedBookingStatus: string = nextBookingStatus;
  const previousPaymentStatus = payment.status;
  let eventContext: TransactionEventContext | undefined;
  await services.prisma.$transaction(async (tx) => {
    eventContext = services.publisher ? services.publisher.createContext(tx) : { tx, events: [] };
    const paymentUpdate = await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: {
          in: [PaymentStatus.CREATED, PaymentStatus.AUTHORIZED],
        },
      },
      data: { status: PaymentStatus.CANCELLED },
    });

    if (paymentUpdate.count === 0) {
      const latestPayment = await tx.payment.findUnique({
        where: { id: paymentId },
        select: { status: true },
      });
      const latestBookingIntent = await tx.bookingIntent.findUnique({
        where: { id: payment.bookingIntentId },
        select: { status: true },
      });
      if (latestBookingIntent?.status) {
        resolvedBookingStatus = latestBookingIntent.status;
      }

      if (latestPayment?.status === PaymentStatus.SUCCEEDED) {
        services.logger.warn(
          `[compensation] Payment ${paymentId} is already SUCCEEDED; aborting compensation.`,
        );
        compensationAborted = true;
        return;
      }
      services.logger.warn(
        `[compensation] Payment ${paymentId} status is ${latestPayment?.status}; skipping cancellation compensation.`,
      );
      return;
    }

    enforceTransition(previousPaymentStatus, 'CANCELLED');
    await tx.paymentEvent.create({
      data: {
        paymentId,
        eventType: 'payment_cancelled',
        previousStatus: previousPaymentStatus,
        newStatus: 'CANCELLED',
        amount: payment.amount,
        source: 'API',
        createdBy: userId,
      },
    });
    await tx.bookingIntent.updateMany({
      where: {
        id: payment.bookingIntentId,
        status: { not: 'CONFIRMED' },
      },
      data: { status: nextBookingStatus },
    });
    if (bookingId) {
      await services.bookingLifecycleService.updateToFailed(
        bookingId,
        reason,
        snapshot?.flightSnapshot,
        snapshot?.passengerSnapshot,
        snapshot?.departureAt,
        tx,
        eventContext,
      );
    }
  });
  if (eventContext && eventContext.events.length > 0 && services.publisher) {
    await services.publisher.publish(eventContext.events);
  }

  return { compensationAborted, resolvedBookingStatus };
}
