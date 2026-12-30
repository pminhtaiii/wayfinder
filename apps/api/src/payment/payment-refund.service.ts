import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';
import { RefundTransactionService } from '../refund/refund-transaction.service';
import { RefundSettlementService } from '../refund-settlement/refund-settlement.service';
import { RefundPaymentDto } from '@/payment/dto/refund-payment.dto';
import { RefundResolutionAction } from '@/payment/dto/resolve-refund.dto';
import { RefundResponse } from '@shared/types/payment.types';
import { enforceTransition } from '@/payment/payment-state-machine';
import { PaymentStatus, RefundStatus, RefundTriggerType } from '@prisma/client';
import { BookingEventPublisherService } from '@/domain-events';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { hasStripePaymentIntentId } from '@/payment-fulfillment/stripe-payment-intent-reference';
import { EnrolledCancellationRefundService } from './enrolled-cancellation-refund.service';
import { CancellationRefunds, toSafeStripeErrorCode } from './cancellation-refunds';

@Injectable()
export class PaymentRefundService {
  private readonly logger = new Logger(PaymentRefundService.name);

  private readonly cancellations: CancellationRefunds;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly idempotencyService: PaymentIdempotencyService,
    auditService: AuditService,
    private readonly refundTransactionService: RefundTransactionService,
    private readonly refundSettlementService: RefundSettlementService,
    publisher: BookingEventPublisherService,
    bookingLifecycleService: BookingLifecycleService,
    @Optional() private readonly enrolledRefunds?: EnrolledCancellationRefundService,
  ) {
    this.cancellations = new CancellationRefunds(
      prisma,
      stripeService,
      auditService,
      refundTransactionService,
      refundSettlementService,
      publisher,
      bookingLifecycleService,
      enrolledRefunds,
      (milliseconds) => this.delay(milliseconds),
    );
  }

  /**
   * Initiates a refund for a given payment (admin/user-triggered).
   */
  async initiateRefund(
    paymentId: string,
    dto: RefundPaymentDto,
    idempotencyKey: string,
    userId: string,
    userRole: string,
  ): Promise<RefundResponse> {
    const triggerType = userRole === 'ADMIN' ? RefundTriggerType.ADMIN : RefundTriggerType.USER;

    try {
      // 1. Find Payment with bookingIntent
      const payment = await this.prisma.payment.findUnique({
        where: { id: paymentId },
        include: { bookingIntent: true },
      });

      if (!payment) {
        throw new NotFoundException('Payment not found');
      }

      // 2. Validate user owns the payment (admins bypass ownership check)
      if (userRole !== 'ADMIN' && payment.bookingIntent.userId !== userId) {
        throw new ForbiddenException('You do not own this payment');
      }

      // 3. Validate payment status allows refund
      const previousStatus = payment.status as PaymentStatus;
      enforceTransition(previousStatus, PaymentStatus.REFUND_PENDING);

      const refundIdempotencyKey = `refund:${paymentId}:${idempotencyKey}`;

      const refund = await this.refundTransactionService.reserveTransaction({
        kind: 'DIRECT',
        paymentId,
        amount: dto.amount,
        currency: payment.currency,
        reason: dto.reason || 'requested_by_customer',
        triggerType,
        actorId: userId,
        idempotencyKey: refundIdempotencyKey,
      });

      if (refund.status === RefundStatus.SUCCEEDED) {
        return {
          refundId: refund.id,
          paymentId,
          amount: refund.amount,
          currency: refund.currency,
          status: refund.status,
          triggerType,
        };
      }

      const pendingResponse = {
        refundId: refund.id,
        paymentId,
        amount: dto.amount,
        currency: payment.currency,
        status: RefundStatus.REFUND_PENDING,
        triggerType,
      };
      if (!hasStripePaymentIntentId(payment)) {
        return pendingResponse;
      }
      let stripeRefund;
      try {
        stripeRefund = await this.stripeService.createRefund(
          payment.stripePaymentIntentId,
          dto.amount,
          dto.reason,
          `${idempotencyKey}-stripe-refund`,
        );
      } catch (stripeError) {
        const safeErrorCode = toSafeStripeErrorCode(stripeError);
        await this.refundSettlementService.settleVerifiedOutcome({
          transactionId: refund.id,
          money: { amount: dto.amount, currency: payment.currency },
          outcome: {
            status: 'FAILED',
            errorCode: safeErrorCode,
            occurredAt: new Date().toISOString(),
          },
          provenance: {
            source: 'INLINE',
            actorId: userId,
          },
        });
        throw stripeError;
      }

      await this.prisma.refund.update({
        where: { id: refund.id },
        data: { stripeRefundId: stripeRefund.id },
      });

      return {
        refundId: refund.id,
        paymentId,
        amount: dto.amount,
        currency: payment.currency,
        status: RefundStatus.REFUND_PENDING,
        triggerType,
      };
    } catch (error) {
      this.logger.error(
        `Error in initiateRefund: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  /**
   * Handles charge.refunded webhook event from Stripe.
   */
  async handleChargeRefunded(event: Record<string, unknown>): Promise<void> {
    try {
      const data = event.data as Record<string, unknown>;
      const charge = data.object as Record<string, unknown>;
      const paymentIntentId = charge.payment_intent as string;

      if (!paymentIntentId) {
        this.logger.warn('charge.refunded event missing payment_intent, skipping');
        return;
      }

      // Find the Payment by stripePaymentIntentId
      const payment = await this.prisma.payment.findUnique({
        where: { stripePaymentIntentId: paymentIntentId },
      });

      if (!payment) {
        this.logger.error({
          message: `Payment not found for stripePaymentIntentId: ${paymentIntentId}`,
          eventType: 'charge.refunded',
        });
        return;
      }

      // Match specific Stripe refunds from the event to our REFUND_PENDING records
      const stripeRefunds = (charge.refunds as Record<string, unknown>)?.data as
        | Array<Record<string, unknown>>
        | undefined;
      const stripeRefundIds = stripeRefunds?.map((r) => r.id as string) ?? [];

      if (stripeRefundIds.length === 0) {
        this.logger.error({
          message: `charge.refunded event has no refund IDs for payment ${payment.id}. Dropping event to avoid unfiltered match.`,
          paymentId: payment.id,
        });
        return;
      }

      // A charge can contain both cancellation and unrelated refunds. Keep even
      // settled direct IDs out of cancellation matching on cumulative deliveries.
      const enrolled = !!payment.fulfillmentWorkflowId;
      const known = await this.prisma.refund.findMany({
        where: {
          paymentId: payment.id,
          ...(enrolled
            ? { cancellationRefundObligationId: null }
            : { status: RefundStatus.REFUND_PENDING }),
          stripeRefundId: { in: stripeRefundIds },
        },
      });

      const matchedStripeIds = new Set(known.map((r) => r.stripeRefundId));
      const explicitMatches = enrolled
        ? known.filter((r) => r.status === RefundStatus.REFUND_PENDING)
        : known;
      const unmatched = stripeRefunds?.filter((r) => !matchedStripeIds.has(r.id as string)) ?? [];
      let unmatchedStripeIds = unmatched.map((r) => r.id as string);
      if (enrolled && unmatched.length) {
        if (!this.enrolledRefunds) throw new ConflictException('Refund workflow unavailable');
        const handled = await this.enrolledRefunds.handleEvent(payment, {
          ...event,
          data: { ...data, object: { ...charge, refunds: { data: unmatched } } },
        });
        // The journal owns unmatched cancellation evidence. Never late-bind
        // those IDs, but still settle explicit direct refunds in the same event.
        if (handled) unmatchedStripeIds = [];
      }

      // Phase 2: for any Stripe IDs that had no explicit match, attempt to atomically
      // bind one null-ID REFUND_PENDING row per unmatched ID. We update exactly one
      // row at a time (LIMIT 1 via sub-select) so two concurrent webhooks cannot both
      // claim the same null row.
      const lateBindMatches: Array<{ id: string; amount: number; stripeRefundId?: string | null }> =
        [];
      for (const stripeId of unmatchedStripeIds) {
        const claimed = await this.prisma.$queryRaw<
          Array<{ id: string; amount: number; stripeRefundId?: string | null }>
        >`
          UPDATE "refunds"
          SET    "stripeRefundId" = ${stripeId}
          WHERE  id = (
            SELECT id FROM "refunds"
            WHERE  "paymentId" = ${payment.id}
              AND  status = 'REFUND_PENDING'
              AND  "stripeRefundId" IS NULL
            ORDER BY "createdAt" ASC
            LIMIT  1
            FOR UPDATE SKIP LOCKED
          )
          RETURNING id, amount, "stripeRefundId"
        `;
        if (claimed.length > 0) {
          lateBindMatches.push(...claimed);
        } else {
          this.logger.warn({
            message: `Stripe refund ID ${stripeId} could not be bound to any REFUND_PENDING row for payment ${payment.id}`,
            paymentId: payment.id,
            stripeRefundId: stripeId,
          });
        }
      }

      const pendingRefunds = [...explicitMatches, ...lateBindMatches];

      if (pendingRefunds.length === 0) {
        this.logger.warn({
          message: `No matching REFUND_PENDING refunds found for payment ${payment.id} and Stripe refund IDs ${stripeRefundIds.join(', ')}`,
          paymentId: payment.id,
          stripeRefundIds,
        });
        return;
      }

      for (const pendingRefund of pendingRefunds) {
        const stripeRefundId = pendingRefund.stripeRefundId || stripeRefundIds[0];
        await this.refundSettlementService.settleVerifiedOutcome({
          transactionId: pendingRefund.id,
          money: {
            amount: pendingRefund.amount,
            currency: payment.currency,
          },
          outcome: {
            status: 'SUCCEEDED',
            providerReference: stripeRefundId,
            occurredAt: new Date().toISOString(),
          },
          provenance: {
            source: 'WEBHOOK',
            externalEventId: event.id as string,
            metadata: {
              paymentIntentId,
              stripeRefundId,
            },
          },
        });
      }

      this.logger.log({
        message: `charge.refunded processed for payment ${payment.id}`,
        paymentId: payment.id,
        pendingRefundsCount: pendingRefunds.length,
      });
    } catch (error) {
      this.logger.error(
        `Error in handleChargeRefunded: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  /**
   * Triggers an automated/system-initiated refund (e.g., for failed Duffel bookings).
   */
  async triggerAutomatedRefund(paymentId: string, reason: string): Promise<RefundResponse> {
    try {
      const idempotencyKey = `refund:${paymentId}:${reason}:1`;

      // Find the payment
      const payment = await this.prisma.payment.findUnique({
        where: { id: paymentId },
        include: { bookingIntent: true },
      });

      if (!payment) {
        throw new NotFoundException('Payment not found');
      }

      // Validate payment status allows refund
      const previousStatus = payment.status as PaymentStatus;
      enforceTransition(previousStatus, PaymentStatus.REFUND_PENDING);

      // Calculate total already refunded
      const succeededRefunds = await this.prisma.refund.findMany({
        where: { paymentId, status: 'SUCCEEDED' },
        select: { amount: true },
      });

      const totalRefunded = succeededRefunds.reduce(
        (sum: number, r: { amount: number }) => sum + r.amount,
        0,
      );

      const refundableAmount = payment.amount - totalRefunded;
      if (refundableAmount <= 0) {
        throw new BadRequestException('No refundable amount remaining');
      }

      const refund = await this.refundTransactionService.reserveTransaction({
        kind: 'DIRECT',
        paymentId,
        amount: refundableAmount,
        currency: payment.currency,
        reason,
        triggerType: RefundTriggerType.SYSTEM_AUTOMATED,
        idempotencyKey,
      });

      if (refund.status === RefundStatus.SUCCEEDED) {
        return {
          refundId: refund.id,
          paymentId,
          amount: refund.amount,
          currency: refund.currency,
          status: refund.status,
          triggerType: RefundTriggerType.SYSTEM_AUTOMATED,
        };
      }

      const pendingResponse = {
        refundId: refund.id,
        paymentId,
        amount: refundableAmount,
        currency: payment.currency,
        status: RefundStatus.REFUND_PENDING,
        triggerType: RefundTriggerType.SYSTEM_AUTOMATED,
      };
      if (!hasStripePaymentIntentId(payment)) {
        return pendingResponse;
      }
      let stripeRefund;
      try {
        stripeRefund = await this.stripeService.createRefund(
          payment.stripePaymentIntentId,
          refundableAmount,
          reason,
          `${idempotencyKey}-stripe-refund`,
        );
      } catch (stripeError) {
        const safeErrorCode = toSafeStripeErrorCode(stripeError);
        await this.refundSettlementService.settleVerifiedOutcome({
          transactionId: refund.id,
          money: { amount: refundableAmount, currency: payment.currency },
          outcome: {
            status: 'FAILED',
            errorCode: safeErrorCode,
            occurredAt: new Date().toISOString(),
          },
          provenance: {
            source: 'INLINE',
          },
        });
        throw stripeError;
      }

      const settlement = await this.refundSettlementService.settleVerifiedOutcome({
        transactionId: refund.id,
        money: { amount: refundableAmount, currency: payment.currency },
        outcome: {
          status: 'SUCCEEDED',
          providerReference: stripeRefund.id,
          occurredAt: new Date().toISOString(),
        },
        provenance: {
          source: 'INLINE',
        },
      });

      return {
        refundId: refund.id,
        paymentId,
        amount: refundableAmount,
        currency: payment.currency,
        status: settlement.transactionStatus,
        triggerType: RefundTriggerType.SYSTEM_AUTOMATED,
      };
    } catch (error) {
      this.logger.error(
        `Error in triggerAutomatedRefund: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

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
    return this.cancellations.processCancellationRefund(input);
  }

  /** Called only after the cron worker has CAS-claimed a due cancellation refund. */
  async recoverScheduledCancellationRefund(refundId: string): Promise<void> {
    return this.cancellations.recoverScheduledCancellationRefund(refundId);
  }

  async resolveEscalatedCancellationRefund(
    refundId: string,
    action: RefundResolutionAction,
    actorId?: string,
  ): Promise<{ refundId: string; refundStatus: string; bookingStatus: string }> {
    return this.cancellations.resolveEscalatedCancellationRefund(refundId, action, actorId);
  }

  async listEscalatedRefunds() {
    return this.cancellations.listEscalatedRefunds();
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}
