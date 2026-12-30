import { ConflictException, HttpStatus, InternalServerErrorException } from '@nestjs/common';
import * as crypto from 'crypto';
import type { TransactionEventContext } from '@/domain-events';
import { writeConfirmation } from './types';
import type { PaymentMethodService } from '@/payment/payment-method.service';
import { enforceTransition } from '@/payment/payment-state-machine';
import type { BookingConfirmation, ConfirmationServices, Confirmation } from './types';
import type { PassengerEnrichmentInput, PersistedOrderEvidence } from '../ports';

export function mapPassengerEnrichment(
  passengers?: Array<{
    id?: string;
    givenName?: string;
    familyName?: string;
    firstName?: string;
    lastName?: string;
    title?: string | null;
    gender?: string | null;
    dateOfBirth?: Date | string | null;
    type?: string | null;
    passengerType?: string | null;
    email?: string | null;
    phoneNumber?: string | null;
  }>,
): PassengerEnrichmentInput[] {
  return (passengers || []).map((p) => ({
    id: p.id,
    firstName: p.givenName || p.firstName,
    lastName: p.familyName || p.lastName,
    title: p.title ?? undefined,
    gender: p.gender ?? undefined,
    dateOfBirth: p.dateOfBirth
      ? p.dateOfBirth instanceof Date
        ? p.dateOfBirth.toISOString().split('T')[0]
        : String(p.dateOfBirth).split('T')[0]
      : undefined,
    passengerType: p.type ? String(p.type).toLowerCase() : (p.passengerType ?? undefined),
    email: p.email ?? undefined,
    phoneNumber: p.phoneNumber ?? undefined,
  }));
}

export function isOrder(value: unknown): value is PersistedOrderEvidence {
  return (
    typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string'
  );
}

export async function restoreCompleted(
  services: ConfirmationServices,
  request: Confirmation,
): Promise<unknown> {
  const { payment, ownership: currentOwnership } = request;
  if (payment.status === 'SUCCEEDED') {
    const duffelEvent = await services.prisma.paymentEvent.findFirst({
      where: {
        paymentId: payment.id,
        eventType: 'duffel_order_created',
      },
      orderBy: { createdAt: 'desc' },
    });

    // Metadata stored in paymentEvent is a Prisma Json object containing the order details
    const duffelOrder = duffelEvent?.metadata;
    if (!isOrder(duffelOrder)) {
      throw new InternalServerErrorException('Duffel order details not found in payment history.');
    }

    const successResponse = {
      success: true,
      paymentId: payment.id,
      status: 'SUCCEEDED',
      bookingReference: duffelOrder.bookingReference || duffelOrder.booking_reference,
      duffelOrderId: duffelOrder.id,
    };

    await services.idempotency.completeSagaKeyAtomic(
      currentOwnership,
      HttpStatus.OK,
      successResponse,
    );
    return successResponse;
  } else {
    const duffelEvent = await services.prisma.paymentEvent.findFirst({
      where: {
        paymentId: payment.id,
        eventType: 'duffel_order_created',
      },
      orderBy: { createdAt: 'desc' },
    });

    const errorMsg = duffelEvent
      ? 'Stripe capture failed or background processing failed. Duffel order cancelled and hold released.'
      : 'Duffel booking failed. Payment hold released.';

    const bookingIntent = await services.prisma.bookingIntent.findUnique({
      where: { id: payment.bookingIntentId },
    });

    const failureResponse = {
      success: false,
      error: errorMsg,
      bookingStatus: bookingIntent?.status || 'CANCELLED',
    };

    await services.idempotency.completeSagaKeyAtomic(
      currentOwnership,
      HttpStatus.BAD_GATEWAY,
      failureResponse,
    );
    return failureResponse;
  }
}

export async function completeCaptured(
  services: ConfirmationServices,
  request: BookingConfirmation,
  paymentMethodService: PaymentMethodService,
): Promise<unknown> {
  const { payment, userId, control, ownership: currentOwnership, bookingId } = request;
  const duffelEvent = await services.prisma.paymentEvent.findFirst({
    where: {
      paymentId: payment.id,
      eventType: 'duffel_order_created',
    },
    orderBy: { createdAt: 'desc' },
  });

  const rawOrder = duffelEvent?.metadata;
  if (!isOrder(rawOrder) || !rawOrder.id) {
    throw new InternalServerErrorException('Duffel order details not found in payment history.');
  }

  const fullBookingIntent = await services.prisma.bookingIntent.findUnique({
    where: { id: payment.bookingIntentId },
    include: { passengers: true, user: true },
  });

  const passengerEnrichment = mapPassengerEnrichment(fullBookingIntent?.passengers);
  const contactEmail = fullBookingIntent?.user?.email || '';

  const snapshotOutcome = await services.fulfillmentGateway.retrieveOrderSnapshot(
    rawOrder.id,
    rawOrder,
    passengerEnrichment,
    contactEmail,
    control,
  );

  const transactionId = crypto.randomUUID();
  if (payment.status !== 'SUCCEEDED') {
    const previousPaymentStatus = payment.status;
    enforceTransition(previousPaymentStatus, 'SUCCEEDED');
    await services.idempotency.assertOwned(currentOwnership);

    let eventContext: TransactionEventContext | undefined;
    await writeConfirmation(services, request, async (tx) => {
      eventContext = services.publisher ? services.publisher.createContext(tx) : { tx, events: [] };
      const updateResult = await tx.payment.updateMany({
        where: { id: payment.id, status: 'AUTHORIZED' },
        data: { status: 'SUCCEEDED' },
      });
      if (updateResult.count === 0) {
        throw new ConflictException(`Payment ${payment.id} is no longer in AUTHORIZED status`);
      }

      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          eventType: 'payment_captured',
          previousStatus: previousPaymentStatus,
          newStatus: 'SUCCEEDED',
          amount: payment.amount,
          source: 'API',
          createdBy: userId,
        },
      });

      await tx.bookingIntent.update({
        where: { id: payment.bookingIntentId },
        data: { status: 'CONFIRMED' },
      });
      if (request.enrolled && payment.fulfillmentWorkflowId) {
        await tx.fulfillmentWorkflow.update({
          where: { id: payment.fulfillmentWorkflowId, currentPaymentId: payment.id },
          data: { state: 'COMPLETED', currentCheckpoint: 'completed', nextReconcileAt: null },
        });
      }

      const pnr = rawOrder.bookingReference || rawOrder.booking_reference || '';
      await services.bookingLifecycleService.confirmBooking(
        bookingId,
        pnr,
        rawOrder.id,
        snapshotOutcome.flightSnapshot,
        snapshotOutcome.passengerSnapshot,
        tx,
        eventContext,
        { paymentId: payment.id, bookingIntentId: payment.bookingIntentId, userId },
      );

      await tx.ledgerEntry.createMany({
        data: [
          {
            paymentId: payment.id,
            transactionId,
            accountId: 'CUSTOMER_RECEIVABLE',
            entryType: 'DEBIT',
            amount: payment.amount,
            currency: payment.currency,
          },
          {
            paymentId: payment.id,
            transactionId,
            accountId: 'PLATFORM_REVENUE',
            entryType: 'CREDIT',
            amount: payment.amount,
            currency: payment.currency,
          },
        ],
      });
    });
    if (eventContext && eventContext.events.length > 0 && services.publisher) {
      try {
        await services.publisher.publish(eventContext.events);
      } catch (error) {
        services.logger.error(
          `[executeConfirmPayment] Failed to dispatch domain events after confirming payment ${payment.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }

    await services.auditService.createLog(services.prisma, {
      userId,
      action: 'payment_captured',
      resourceType: 'Payment',
      resourceId: payment.id,
      metadata: {
        transactionId,
        amount: payment.amount,
        currency: payment.currency,
      },
    });

    const pnr = rawOrder.bookingReference || rawOrder.booking_reference;
    await services.auditService.createLog(services.prisma, {
      userId,
      action: 'booking_confirmed',
      resourceType: 'BookingIntent',
      resourceId: payment.bookingIntentId,
      metadata: {
        pnr,
        duffelOrderId: rawOrder.id,
      },
    });
  }

  if (payment.stripeCustomerId) {
    try {
      await paymentMethodService.saveMethod(
        userId,
        payment.stripeCustomerId,
        payment.stripePaymentIntentId,
      );
    } catch (methodError: unknown) {
      services.logger.warn(
        `[executeConfirmPayment] Unable to save payment method for payment ${payment.id}: ${
          methodError instanceof Error ? methodError.message : String(methodError)
        }`,
      );
    }
  }

  const bookingReference = rawOrder.bookingReference || rawOrder.booking_reference;
  const successResponse = {
    success: true,
    paymentId: payment.id,
    status: 'SUCCEEDED',
    bookingReference,
    duffelOrderId: rawOrder.id,
  };

  await services.idempotency.completeSagaKeyAtomic(
    currentOwnership,
    HttpStatus.OK,
    successResponse,
  );

  return successResponse;
}
