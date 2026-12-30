import { Logger } from '@nestjs/common';
import { RefundStatus, RefundTriggerType } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { RefundTransactionService } from '@/refund/refund-transaction.service';
import { RefundSettlementService } from '@/refund-settlement/refund-settlement.service';
import { hasStripePaymentIntentId } from '@/payment-fulfillment/stripe-payment-intent-reference';

export class BookingRecoveryRefund {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly refundTransactionService: RefundTransactionService,
    private readonly refundSettlementService: RefundSettlementService,
    private readonly logger: Logger,
  ) {}
  async triggerAutomatedRefund(paymentId: string, reason: string): Promise<void> {
    const idempotencyKey = `refund:${paymentId}:${reason}:1`;

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      this.logger.warn(`Payment ${paymentId} not found for automated refund`);
      return;
    }

    if (!hasStripePaymentIntentId(payment)) return;

    const succeededRefunds = await this.prisma.refund.findMany({
      where: { paymentId, status: RefundStatus.SUCCEEDED },
      select: { amount: true },
    });

    const totalRefunded = succeededRefunds.reduce((sum, r) => sum + r.amount, 0);
    const refundableAmount = payment.amount - totalRefunded;

    if (refundableAmount <= 0) {
      this.logger.warn(`No refundable amount remaining for payment ${paymentId}`);
      return;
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
      return;
    }

    let stripeRefund: { id: string };
    try {
      stripeRefund = await this.stripeService.createRefund(
        payment.stripePaymentIntentId,
        refundableAmount,
        reason,
        `${idempotencyKey}-stripe-refund`,
      );
    } catch (stripeError) {
      const safeErrorCode = this.toSafeStripeErrorCode(stripeError);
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

    await this.refundSettlementService.settleVerifiedOutcome({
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
  }

  private toSafeStripeErrorCode(error: unknown): string {
    if (typeof error !== 'object' || error === null) return 'STRIPE_UNKNOWN_ERROR';
    const candidate = error as { statusCode?: unknown; code?: unknown };
    if (typeof candidate.code === 'string' && /^[A-Z0-9_:-]{1,80}$/.test(candidate.code))
      return candidate.code;
    if (typeof candidate.statusCode === 'number') return `HTTP_${candidate.statusCode}`;
    return 'STRIPE_UNKNOWN_ERROR';
  }
}
