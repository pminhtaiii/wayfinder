import { ConflictException, Injectable } from '@nestjs/common';
import type { Payment, Refund } from '@prisma/client';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { StripeService } from '@/common/stripe.service';
import { PrismaService } from '@/prisma/prisma.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from '@/payment-fulfillment/fulfillment-workflow.repository';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { RefundSettlementService } from '@/refund-settlement/refund-settlement.service';

const observation = z.object({
  id: z.string().regex(/^re_[A-Za-z0-9_]+$/),
  payment_intent: z.string(),
  amount: z.number().int().positive(),
  currency: z.string().length(3).optional(),
  status: z.string(),
});
const webhook = z.object({
  id: z.string().min(1),
  type: z.literal('charge.refunded'),
  data: z.object({
    object: z.object({
      payment_intent: z.string(),
      currency: z.string().length(3),
      refunds: z.object({ data: observation.array() }),
    }),
  }),
});

function fingerprint(refund: Refund): string {
  return (
    'sha256:' +
    createHash('sha256')
      .update(JSON.stringify([refund.id, refund.paymentId, refund.amount, refund.currency]))
      .digest('hex')
  );
}

@Injectable()
export class EnrolledCancellationRefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly claims: FulfillmentWorkflowRepository,
    private readonly journal: ProviderOperationService,
    private readonly settlements: RefundSettlementService,
  ) {}

  private async withClaim(
    payment: Payment,
    run: (claim: WorkflowClaim) => Promise<boolean>,
  ): Promise<boolean> {
    const claim = await this.claims.acquireClaim(payment.bookingIntentId, {
      kind: 'RECOVERY',
      actorId: null,
    });
    if (!claim) throw new ConflictException('Refund reconciliation already in progress');
    try {
      if (claim.workflowId !== payment.fulfillmentWorkflowId)
        throw new ConflictException('Refund workflow mismatch');
      return await run(claim);
    } finally {
      await this.claims.releaseClaim(claim);
    }
  }

  async dispatch(payment: Payment, refund: Refund, key: string): Promise<boolean> {
    const intentId = payment.stripePaymentIntentId;
    if (
      !intentId ||
      refund.paymentId !== payment.id ||
      !refund.cancellationRefundObligationId ||
      refund.status !== 'REFUND_PENDING' ||
      refund.amount <= 0 ||
      refund.amount > payment.amount ||
      refund.currency.toLowerCase() !== payment.currency.toLowerCase()
    )
      return false;
    return this.withClaim(payment, async (claim) => {
      const capture = await this.prisma.providerOperation.findFirst({
        where: {
          workflowId: claim.workflowId,
          paymentId: payment.id,
          purpose: 'CAPTURE',
          provider: 'STRIPE',
          status: 'CONFIRMED',
          providerObjectId: intentId,
          workflow: { currentPaymentId: payment.id },
        },
      });
      if (!capture) return false;
      const op = await this.journal.getOrCreateOperation(claim, {
        provider: 'STRIPE',
        paymentId: payment.id,
        purpose: 'REFUND',
        logicalSequence: payment.attemptNumber,
      });
      const current = await this.prisma.providerOperation.findUniqueOrThrow({
        where: { id: op.id },
      });
      if (current.status !== 'NOT_STARTED' || refund.stripeRefundId) return false;
      const attempt = await this.journal.prepareAttempt(claim, {
        operationId: op.id,
        kind: 'DISPATCH',
        requestFingerprint: fingerprint(refund),
      });
      const response = await this.stripe
        .createRefund(intentId, refund.amount, 'requested_by_customer', key, false)
        .catch(() => null);
      const parsed = observation.safeParse(response);
      const data =
        parsed.success &&
        parsed.data.payment_intent === intentId &&
        parsed.data.amount === refund.amount &&
        parsed.data.currency?.toLowerCase() === payment.currency.toLowerCase()
          ? parsed.data
          : null;
      return this.record(claim, attempt.id, refund, data);
    });
  }

  /** Return true for journal-owned refunds even when evidence is incomplete. */
  async handleEvent(payment: Payment, event: Record<string, unknown>): Promise<boolean> {
    if (!payment.fulfillmentWorkflowId) return false;
    const operation = await this.prisma.providerOperation.findFirst({
      where: {
        workflowId: payment.fulfillmentWorkflowId,
        paymentId: payment.id,
        provider: 'STRIPE',
        purpose: 'REFUND',
      },
      include: { attempts: { where: { kind: 'DISPATCH' } } },
    });
    if (!operation) return false;
    const parsed = webhook.safeParse(event);
    if (!parsed.success) return true;
    const charge = parsed.data.data.object;
    if (
      charge.payment_intent !== payment.stripePaymentIntentId ||
      charge.currency.toLowerCase() !== payment.currency.toLowerCase()
    )
      return true;
    return this.withClaim(payment, async (claim) => {
      const refunds = await this.prisma.refund.findMany({
        where: {
          paymentId: payment.id,
          cancellationRefundObligationId: { not: null },
          status: 'REFUND_PENDING',
        },
      });
      const matching = refunds.filter((r) =>
        operation.attempts.some((a) => a.requestFingerprint === fingerprint(r)),
      );
      const refund = matching[0];
      if (!refund || matching.length !== 1) return true;
      const candidates = charge.refunds.data.filter(
        (item) =>
          item.payment_intent === payment.stripePaymentIntentId &&
          item.amount === refund.amount &&
          (item.currency ?? charge.currency).toLowerCase() === refund.currency.toLowerCase() &&
          (!refund.stripeRefundId || refund.stripeRefundId === item.id) &&
          (!operation.providerObjectId || operation.providerObjectId === item.id),
      );
      const data = candidates[0];
      if (!data || candidates.length !== 1 || data.status !== 'succeeded') return true;
      if (operation.status === 'CONFIRMED' && operation.providerObjectId === data.id) {
        await this.settle(refund, data.id, parsed.data.id);
        return true;
      }
      if (operation.status !== 'PREPARED' && operation.status !== 'UNRESOLVED') return true;
      const attempt = await this.journal.prepareAttempt(claim, {
        operationId: operation.id,
        kind: 'RECONCILIATION',
        requestFingerprint: fingerprint(refund),
      });
      await this.record(claim, attempt.id, refund, data, parsed.data.id);
      return true;
    });
  }

  private async record(
    claim: WorkflowClaim,
    attemptId: string,
    refund: Refund,
    data: z.infer<typeof observation> | null,
    eventId?: string,
  ): Promise<boolean> {
    const confirmed = data?.status === 'succeeded';
    const recorded = await this.journal.recordOutcome(claim, {
      attemptId,
      eventType: 'cancellation_refund_observed',
      outcome: confirmed ? 'CONFIRMED' : 'UNRESOLVED',
      providerObjectId: data?.id ?? null,
      amount: data?.amount ?? null,
      currency: data ? refund.currency : null,
      observedAt: new Date(),
      safeEvidence: eventId
        ? {
            providerEventId: eventId,
            providerStatus: 'succeeded',
            evidenceSource: 'WEBHOOK',
            linkage: {
              bookingIntentMatched: true,
              offerMatched: false,
              passengerSetMatched: false,
              itineraryMatched: false,
            },
          }
        : null,
    });
    if (recorded.kind !== 'ADVANCED' || !confirmed) return false;
    return this.settle(refund, data.id, eventId);
  }

  private async settle(refund: Refund, reference: string, eventId?: string): Promise<boolean> {
    const result = await this.settlements.settleVerifiedOutcome({
      transactionId: refund.id,
      money: { amount: refund.amount, currency: refund.currency },
      outcome: {
        status: 'SUCCEEDED',
        providerReference: reference,
        occurredAt: new Date().toISOString(),
      },
      provenance: eventId ? { source: 'WEBHOOK', externalEventId: eventId } : { source: 'INLINE' },
    });
    return result.transactionStatus === 'SUCCEEDED';
  }
}
