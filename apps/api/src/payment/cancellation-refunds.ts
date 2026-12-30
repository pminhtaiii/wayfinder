import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { AuditService } from '@/audit/audit.service';
import { RefundTransactionService } from '../refund/refund-transaction.service';
import { RefundSettlementService } from '../refund-settlement/refund-settlement.service';
import { RefundResolutionAction } from '@/payment/dto/resolve-refund.dto';
import { BookingStatus, RefundStatus, RefundTriggerType } from '@prisma/client';
import * as crypto from 'crypto';
import { BookingEventPublisherService, PublishableEvent } from '@/domain-events';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { hasStripePaymentIntentId } from '@/payment-fulfillment/stripe-payment-intent-reference';
import { EnrolledCancellationRefundService } from './enrolled-cancellation-refund.service';

export function toSafeStripeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'STRIPE_UNKNOWN_ERROR';
  const candidate = error as { statusCode?: unknown; code?: unknown };
  if (typeof candidate.code === 'string' && /^[A-Z0-9_:-]{1,80}$/.test(candidate.code))
    return candidate.code;
  if (typeof candidate.statusCode === 'number') return `HTTP_${candidate.statusCode}`;
  return 'STRIPE_UNKNOWN_ERROR';
}

export class CancellationRefunds {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly auditService: AuditService,
    private readonly refundTransactionService: RefundTransactionService,
    private readonly refundSettlementService: RefundSettlementService,
    private readonly publisher: BookingEventPublisherService,
    private readonly bookingLifecycleService: BookingLifecycleService,
    private readonly enrolledRefunds: EnrolledCancellationRefundService | undefined,
    private readonly delay: (milliseconds: number) => Promise<void>,
  ) {}

  async processCancellationRefund(input: {
    bookingId: string;
    paymentId: string;
    amount: number;
    currency: string;
  }): Promise<{
    refundStatus: string;
    refundAmount: string;
    nextRetryAt?: string;
  }> {
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw new BadRequestException('Cancellation refund amount must be a positive integer');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { id: input.paymentId },
      include: { bookingIntent: { select: { userId: true } } },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: input.bookingId },
      select: { id: true, paymentId: true, status: true },
    });
    if (!booking || booking.paymentId !== payment.id) {
      throw new NotFoundException('Cancellation booking not found for payment');
    }

    const refundAmount = this.toMajorCurrency(input.amount);
    if (booking.status === 'CANCELLED_AND_REFUNDED') {
      return { refundStatus: 'SUCCEEDED', refundAmount };
    }

    const obligation = await this.prisma.cancellationRefundObligation.findUnique({
      where: { bookingId: input.bookingId },
    });
    if (!obligation) {
      throw new NotFoundException('Cancellation refund obligation not found');
    }

    const idempotencyKey = `cancellation-refund:${obligation.id}:1`;

    const refund = await this.refundTransactionService.reserveTransaction({
      kind: 'CANCELLATION',
      paymentId: input.paymentId,
      cancellationRefundObligationId: obligation.id,
      cancellationBookingId: input.bookingId,
      amount: input.amount,
      currency: input.currency,
      triggerType: RefundTriggerType.SYSTEM_AUTOMATED,
      idempotencyKey,
    });

    if (refund.status === 'SUCCEEDED') {
      return { refundStatus: 'SUCCEEDED', refundAmount };
    }

    if (!hasStripePaymentIntentId(payment)) {
      return { refundStatus: RefundStatus.REFUND_PENDING, refundAmount };
    }
    if (payment.fulfillmentWorkflowId) {
      if (!this.enrolledRefunds) throw new ConflictException('Refund workflow unavailable');
      const settled = await this.enrolledRefunds.dispatch(payment, refund, idempotencyKey);
      return { refundStatus: settled ? 'SUCCEEDED' : 'REFUND_PENDING', refundAmount };
    }
    let stripeRefund: { id: string } | null;
    try {
      stripeRefund = await this.createCancellationRefundWithRetries(
        payment.stripePaymentIntentId,
        input.amount,
        idempotencyKey,
      );
    } catch (error) {
      await this.refundSettlementService.settleVerifiedOutcome({
        transactionId: refund.id,
        money: { amount: input.amount, currency: input.currency },
        outcome: {
          status: 'FAILED',
          errorCode: 'REFUND_FAILED_NEEDS_ATTENTION',
          occurredAt: new Date().toISOString(),
        },
        provenance: { source: 'INLINE' },
      });
      throw error;
    }

    if (!stripeRefund) {
      const nextRetryAt = new Date(Date.now() + 60_000);
      await this.prisma.refund.updateMany({
        where: { id: refund.id, status: RefundStatus.REFUND_PENDING },
        data: { status: RefundStatus.REFUND_RETRY_SCHEDULED, nextRetryAt },
      });
      return {
        refundStatus: RefundStatus.REFUND_RETRY_SCHEDULED,
        refundAmount,
        nextRetryAt: nextRetryAt.toISOString(),
      };
    }

    await this.refundSettlementService.settleVerifiedOutcome({
      transactionId: refund.id,
      money: { amount: input.amount, currency: input.currency },
      outcome: {
        status: 'SUCCEEDED',
        providerReference: stripeRefund.id,
        occurredAt: new Date().toISOString(),
      },
      provenance: { source: 'INLINE' },
    });

    return { refundStatus: 'SUCCEEDED', refundAmount };
  }

  /** Called only after the cron worker has CAS-claimed a due cancellation refund. */
  async recoverScheduledCancellationRefund(refundId: string): Promise<void> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        payment: { select: { id: true, stripePaymentIntentId: true, currency: true } },
        idempotencyKey: { select: { key: true } },
      },
    });
    if (
      !refund ||
      refund.status !== RefundStatus.REFUND_PROCESSING ||
      !refund.cancellationRefundObligationId
    ) {
      return;
    }

    if (!hasStripePaymentIntentId(refund.payment)) {
      return;
    }
    if (
      !refund.idempotencyKeyCreatedAt ||
      this.isIdempotencyKeyUnsafe(refund.idempotencyKeyCreatedAt)
    ) {
      await this.refundSettlementService.settleVerifiedOutcome({
        transactionId: refund.id,
        money: { amount: refund.amount, currency: refund.currency },
        outcome: {
          status: 'FAILED',
          errorCode: 'IDEMPOTENCY_KEY_SAFETY_WINDOW',
          occurredAt: new Date().toISOString(),
        },
        provenance: { source: 'CRON' },
      });
      return;
    }

    try {
      const stripeRefund = await this.stripeService.createRefund(
        refund.payment.stripePaymentIntentId,
        refund.amount,
        'requested_by_customer',
        refund.idempotencyKey.key,
      );
      await this.refundSettlementService.settleVerifiedOutcome({
        transactionId: refund.id,
        money: { amount: refund.amount, currency: refund.currency },
        outcome: {
          status: 'SUCCEEDED',
          providerReference: stripeRefund.id,
          occurredAt: new Date().toISOString(),
        },
        provenance: { source: 'CRON' },
      });
    } catch (error: unknown) {
      const errorCode = toSafeStripeErrorCode(error);
      if (!this.isTransientStripeError(error) || refund.retryCount >= 3) {
        await this.refundSettlementService.settleVerifiedOutcome({
          transactionId: refund.id,
          money: { amount: refund.amount, currency: refund.currency },
          outcome: {
            status: 'FAILED',
            errorCode,
            occurredAt: new Date().toISOString(),
          },
          provenance: { source: 'CRON' },
        });
        return;
      }

      const delay = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000][refund.retryCount] ?? 5 * 60_000;
      await this.prisma.refund.updateMany({
        where: { id: refund.id, status: RefundStatus.REFUND_PROCESSING },
        data: {
          status: RefundStatus.REFUND_RETRY_SCHEDULED,
          retryCount: { increment: 1 },
          nextRetryAt: new Date(Date.now() + delay),
          lastErrorCode: errorCode,
          lastErrorAt: new Date(),
        },
      });
    }
  }

  async resolveEscalatedCancellationRefund(
    refundId: string,
    action: RefundResolutionAction,
    actorId?: string,
  ): Promise<{ refundId: string; refundStatus: string; bookingStatus: string }> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      select: {
        id: true,
        paymentId: true,
        status: true,
        amount: true,
        currency: true,
        cancellationRefundObligation: { select: { bookingId: true } },
      },
    });
    if (!refund?.cancellationRefundObligation) {
      throw new NotFoundException('Escalated cancellation refund not found');
    }
    const bookingId = refund.cancellationRefundObligation.bookingId;

    if (action === 'RETRY_WITH_FRESH_KEY') {
      let eventsToPublish: PublishableEvent[] = [];
      const result = await this.prisma.$transaction(async (tx) => {
        const context = this.publisher.createContext(tx);
        const key = await tx.idempotencyKey.create({
          data: {
            key: `cancellation-refund:${bookingId}:${crypto.randomUUID()}`,
            requestHash: crypto.randomUUID(),
            customerId: (
              await tx.booking.findUniqueOrThrow({
                where: { id: bookingId },
                select: { userId: true },
              })
            ).userId,
            requestPath: `/api/admin/refunds/${refund.id}/resolve`,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });
        const claim = await tx.refund.updateMany({
          where: { id: refund.id, status: RefundStatus.REFUND_FAILED_NEEDS_ATTENTION },
          data: {
            idempotencyKeyId: key.id,
            idempotencyKeyCreatedAt: new Date(),
            status: RefundStatus.REFUND_RETRY_SCHEDULED,
            retryCount: 0,
            nextRetryAt: new Date(),
            lastErrorCode: null,
            lastErrorAt: null,
          },
        });
        if (claim.count !== 1) {
          throw new ConflictException('Refund is not awaiting manual resolution');
        }
        const bookingUpdate = await this.bookingLifecycleService.updateBookingRefundStatus(
          bookingId,
          BookingStatus.CANCELLED_PENDING_REFUND,
          RefundStatus.REFUND_RETRY_SCHEDULED,
          undefined,
          tx,
          context,
        );
        eventsToPublish = [...context.events];
        return {
          refundStatus: RefundStatus.REFUND_RETRY_SCHEDULED,
          bookingStatus:
            bookingUpdate.updatedBooking?.status ?? BookingStatus.CANCELLED_PENDING_REFUND,
        };
      });

      if (eventsToPublish.length > 0) {
        await this.publisher.publish(eventsToPublish);
      }

      await this.auditService.createLog(null, {
        userId: actorId ?? null,
        action: 'CANCELLATION_REFUND_MANUALLY_RESOLVED',
        resourceType: 'Refund',
        resourceId: refund.id,
        metadata: { action },
      });
      return { refundId: refund.id, ...result };
    }

    if (action === 'MARK_RESOLVED_MANUALLY') {
      if (refund.status !== RefundStatus.REFUND_FAILED_NEEDS_ATTENTION) {
        throw new ConflictException('Refund is not awaiting manual resolution');
      }

      const settlement = await this.refundSettlementService.settleVerifiedOutcome({
        transactionId: refund.id,
        money: { amount: refund.amount, currency: refund.currency },
        outcome: {
          status: 'SUCCEEDED',
          providerReference: 'MANUAL_ADMIN_OVERRIDE',
          occurredAt: new Date().toISOString(),
        },
        provenance: {
          source: 'ADMIN',
          actorId,
        },
      });

      if (!settlement.applied && settlement.transactionStatus !== 'SUCCEEDED') {
        throw new ConflictException('Refund is not awaiting manual resolution');
      }

      await this.auditService.createLog(null, {
        userId: actorId ?? null,
        action: 'CANCELLATION_REFUND_MANUALLY_RESOLVED',
        resourceType: 'Refund',
        resourceId: refund.id,
        metadata: { action },
      });

      return {
        refundId: refund.id,
        refundStatus: 'SUCCEEDED',
        bookingStatus: settlement.bookingStatus || 'CANCELLED_AND_REFUNDED',
      };
    }

    throw new BadRequestException(`Unsupported action: ${action}`);
  }

  async listEscalatedRefunds() {
    const refunds = await this.prisma.refund.findMany({
      where: { status: RefundStatus.REFUND_FAILED_NEEDS_ATTENTION },
      include: {
        cancellationRefundObligation: {
          select: {
            booking: {
              select: { id: true, status: true, pnrReference: true, supplierOrderId: true },
            },
          },
        },
        payment: {
          select: {
            id: true,
            status: true,
            stripePaymentIntentId: true,
            amount: true,
            currency: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return refunds.map(({ cancellationRefundObligation, ...refund }) => ({
      ...refund,
      booking: cancellationRefundObligation?.booking
        ? {
            id: cancellationRefundObligation.booking.id,
            status: cancellationRefundObligation.booking.status,
            pnrReference: cancellationRefundObligation.booking.pnrReference,
            duffelOrderId: cancellationRefundObligation.booking.supplierOrderId,
          }
        : null,
    }));
  }

  private isIdempotencyKeyUnsafe(createdAt: Date): boolean {
    return Date.now() - createdAt.getTime() >= 22 * 60 * 60 * 1000;
  }

  private async createCancellationRefundWithRetries(
    paymentIntentId: string,
    amount: number,
    idempotencyKey: string,
  ): Promise<{ id: string } | null> {
    const retryDelays = [1_000, 3_000, 5_000];
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const refund = await this.stripeService.createRefund(
          paymentIntentId,
          amount,
          'requested_by_customer',
          idempotencyKey,
        );
        return { id: refund.id };
      } catch (error) {
        if (!this.isTransientStripeError(error)) {
          throw error;
        }
        if (attempt < retryDelays.length) {
          await this.delay(retryDelays[attempt]);
        }
      }
    }
    return null;
  }

  private isTransientStripeError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    const candidate = error as { statusCode?: unknown; code?: unknown; message?: unknown };
    const statusCode = candidate.statusCode;
    if (typeof statusCode === 'number' && (statusCode === 429 || statusCode >= 500)) {
      return true;
    }
    const code = typeof candidate.code === 'string' ? candidate.code : '';
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|timeout|connection/i.test(`${code} ${message}`);
  }

  private toMajorCurrency(amount: number): string {
    return (amount / 100).toFixed(2);
  }
}
