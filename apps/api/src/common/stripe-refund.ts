import { StripeService } from './stripe.service';
import {
  PortInvocationControl,
  StripeRefundObservation,
  StripeObservationLinkageFacts,
  NormalizedProviderOutcome,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { extractLinkage, isRecord } from './stripe-observation';

export async function observeRefund(
  stripeService: StripeService,
  semaphore: BoundedSemaphore,
  intentId: string,
  refundKey?: string,
  control?: PortInvocationControl,
): Promise<StripeRefundObservation> {
  const observedAt = new Date();
  const emptyLinkage: StripeObservationLinkageFacts = {
    observedStripeCustomerId: null,
    observedBookingIntentId: null,
    observedPaymentId: null,
  };

  if (!intentId || typeof intentId !== 'string' || intentId.trim() === '') {
    return {
      outcome: 'UNRESOLVED',
      intentId: intentId ?? '',
      succeeded: false,
      observedAt,
      provenance: {
        provider: 'STRIPE',
        source: 'AUTHORITATIVE_READ',
        observedAt,
        attemptId: control?.attemptId,
        operationId: control?.operationId,
        claimFence: control?.claimFence,
        rawStatus: 'missing_id',
      },
      linkage: emptyLinkage,
      errorMessage: 'Nullable or empty intentId cannot be retrieved',
    };
  }

  const targetIntentId = intentId.trim();

  // Only known refund resource IDs are retrievable; Stripe has no durable-operation-key GET mapping.
  if (
    refundKey !== undefined &&
    (typeof refundKey !== 'string' || !/^re_[A-Za-z0-9_]+$/.test(refundKey.trim()))
  ) {
    return {
      outcome: 'UNRESOLVED',
      intentId: targetIntentId,
      refundId: null,
      succeeded: false,
      observedAt,
      provenance: {
        provider: 'STRIPE',
        source: 'AUTHORITATIVE_READ',
        observedAt,
        attemptId: control?.attemptId,
        operationId: control?.operationId,
        claimFence: control?.claimFence,
        rawStatus: 'unavailable_mapping',
      },
      linkage: emptyLinkage,
      errorMessage: 'No supported refund resource mapping for this operation key',
    };
  }

  const release = await semaphore.acquire();
  try {
    if (control) {
      await control.beforeInvoke();
    }

    if (typeof refundKey === 'string' && refundKey.trim() !== '') {
      const targetRefundKey = refundKey.trim();
      let refund: unknown;
      try {
        refund = await stripeService.retrieveRefund(targetRefundKey);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        return {
          outcome: 'UNRESOLVED',
          intentId: targetIntentId,
          refundId: null,
          succeeded: false,
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
            rawStatus: 'unavailable',
          },
          linkage: emptyLinkage,
          errorMessage: err.message,
        };
      }

      if (!isRecord(refund)) {
        return {
          outcome: 'UNRESOLVED',
          intentId: targetIntentId,
          refundId: null,
          succeeded: false,
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
            rawStatus: 'unrecognized_response',
          },
          linkage: emptyLinkage,
          errorMessage: 'Unrecognized Stripe Refund response format',
        };
      }

      const actualRefundId =
        typeof refund['id'] === 'string' && /^re_[A-Za-z0-9_]+$/.test(refund['id'])
          ? refund['id']
          : null;
      let refundPiId: string | null = null;
      if (typeof refund['payment_intent'] === 'string') {
        refundPiId = refund['payment_intent'].trim();
      } else if (
        isRecord(refund['payment_intent']) &&
        typeof refund['payment_intent']['id'] === 'string'
      ) {
        refundPiId = refund['payment_intent']['id'].trim();
      }

      if (refundPiId !== targetIntentId) {
        return {
          outcome: 'UNRESOLVED',
          intentId: targetIntentId,
          refundId: actualRefundId,
          succeeded: false,
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
            rawStatus: 'mismatched_intent',
          },
          linkage: emptyLinkage,
          errorMessage: `Retrieved Refund intent ${refundPiId} does not match target ${targetIntentId}`,
        };
      }

      const rawRefundStatus = typeof refund['status'] === 'string' ? refund['status'] : 'unknown';
      const refundedAmount =
        typeof refund['amount'] === 'number' &&
        Number.isSafeInteger(refund['amount']) &&
        refund['amount'] > 0
          ? refund['amount']
          : undefined;
      const currency =
        typeof refund['currency'] === 'string' && /^[A-Za-z]{3}$/.test(refund['currency'])
          ? refund['currency'].toLowerCase()
          : undefined;

      let outcome: NormalizedProviderOutcome = 'UNRESOLVED';
      let succeeded = false;

      if (
        actualRefundId !== targetRefundKey ||
        refundedAmount === undefined ||
        currency === undefined
      ) {
        outcome = 'UNRESOLVED';
      } else if (rawRefundStatus === 'succeeded') {
        outcome = 'CONFIRMED';
        succeeded = true;
      } else if (rawRefundStatus === 'failed' || rawRefundStatus === 'canceled') {
        outcome = 'DEFINITIVE_FAILURE';
      } else if (rawRefundStatus === 'pending' || rawRefundStatus === 'requires_action') {
        outcome = 'NONFINAL';
      }

      return {
        outcome,
        intentId: targetIntentId,
        refundId: actualRefundId,
        refundedAmount,
        currency,
        rawStatus: rawRefundStatus,
        succeeded,
        observedAt: new Date(),
        provenance: {
          provider: 'STRIPE',
          source: 'AUTHORITATIVE_READ',
          observedAt: new Date(),
          attemptId: control?.attemptId,
          operationId: control?.operationId,
          claimFence: control?.claimFence,
          rawStatus: rawRefundStatus,
        },
        linkage: emptyLinkage,
      };
    }

    let pi: unknown;
    try {
      pi = await stripeService.retrievePaymentIntent(targetIntentId);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      return {
        outcome: 'UNRESOLVED',
        intentId: targetIntentId,
        succeeded: false,
        observedAt: new Date(),
        provenance: {
          provider: 'STRIPE',
          source: 'AUTHORITATIVE_READ',
          observedAt: new Date(),
          attemptId: control?.attemptId,
          operationId: control?.operationId,
          claimFence: control?.claimFence,
          rawStatus: 'unavailable',
        },
        linkage: emptyLinkage,
        errorMessage: err.message,
      };
    }

    if (!isRecord(pi)) {
      return {
        outcome: 'UNRESOLVED',
        intentId: targetIntentId,
        succeeded: false,
        observedAt: new Date(),
        provenance: {
          provider: 'STRIPE',
          source: 'AUTHORITATIVE_READ',
          observedAt: new Date(),
          attemptId: control?.attemptId,
          operationId: control?.operationId,
          claimFence: control?.claimFence,
          rawStatus: 'unrecognized_response',
        },
        linkage: emptyLinkage,
        errorMessage: 'Unrecognized Stripe response format',
      };
    }

    const returnedId = typeof pi['id'] === 'string' ? pi['id'].trim() : '';
    if (returnedId !== targetIntentId) {
      return {
        outcome: 'UNRESOLVED',
        intentId: targetIntentId,
        succeeded: false,
        observedAt: new Date(),
        provenance: {
          provider: 'STRIPE',
          source: 'AUTHORITATIVE_READ',
          observedAt: new Date(),
          attemptId: control?.attemptId,
          operationId: control?.operationId,
          claimFence: control?.claimFence,
          rawStatus: 'mismatched_id',
        },
        linkage: emptyLinkage,
        errorMessage: `Retrieved PaymentIntent ID ${returnedId} does not match target ${targetIntentId}`,
      };
    }

    const rawStatus = typeof pi['status'] === 'string' ? pi['status'] : 'unknown';
    const linkage = extractLinkage(pi);

    // A historical refund list cannot identify the requested logical operation.
    return {
      outcome: 'UNRESOLVED',
      intentId: targetIntentId,
      succeeded: false,
      observedAt: new Date(),
      provenance: {
        provider: 'STRIPE',
        source: 'AUTHORITATIVE_READ',
        observedAt: new Date(),
        attemptId: control?.attemptId,
        operationId: control?.operationId,
        claimFence: control?.claimFence,
        rawStatus,
      },
      linkage,
      errorMessage: 'Requested refund cannot be identified without a known refund resource ID',
    };
  } finally {
    release();
  }
}
