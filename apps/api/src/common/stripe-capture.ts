import { StripeService } from './stripe.service';
import {
  PortInvocationControl,
  StripeCaptureObservation,
  StripeReleaseObservation,
  StripeObservationLinkageFacts,
  NormalizedProviderOutcome,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { extractLinkage, isRecord } from './stripe-observation';

export async function observeCapture(
  stripeService: StripeService,
  semaphore: BoundedSemaphore,
  intentId: string,
  captureKey?: string,
  control?: PortInvocationControl,
): Promise<StripeCaptureObservation> {
  // Stripe GET has no captureKey lookup; a still-capturable intent cannot prove operation failure.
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

  const release = await semaphore.acquire();
  try {
    if (control) {
      await control.beforeInvoke();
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
    const amount =
      typeof pi['amount'] === 'number' && Number.isSafeInteger(pi['amount']) && pi['amount'] > 0
        ? pi['amount']
        : undefined;
    const amountReceived =
      typeof pi['amount_received'] === 'number' &&
      Number.isSafeInteger(pi['amount_received']) &&
      pi['amount_received'] > 0
        ? pi['amount_received']
        : undefined;
    const currency =
      typeof pi['currency'] === 'string' && /^[A-Za-z]{3}$/.test(pi['currency'].trim())
        ? pi['currency'].trim().toLowerCase()
        : undefined;

    const linkage = extractLinkage(pi);

    let outcome: NormalizedProviderOutcome = 'UNRESOLVED';
    let succeeded = false;

    if (rawStatus === 'succeeded') {
      const isFullCapture =
        amountReceived !== undefined &&
        amount !== undefined &&
        amountReceived === amount &&
        currency !== undefined;

      if (isFullCapture) {
        outcome = 'CONFIRMED';
        succeeded = true;
      } else {
        outcome = 'UNRESOLVED';
        succeeded = false;
      }
    } else if (rawStatus === 'canceled') {
      outcome = 'DEFINITIVE_FAILURE';
      succeeded = false;
    } else if (
      rawStatus === 'processing' ||
      rawStatus === 'requires_action' ||
      rawStatus === 'requires_confirmation' ||
      rawStatus === 'requires_payment_method'
    ) {
      outcome = 'NONFINAL';
      succeeded = false;
    }

    return {
      outcome,
      intentId: targetIntentId,
      capturedAmount: amountReceived,
      currency,
      rawStatus,
      succeeded,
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
    };
  } finally {
    release();
  }
}

export async function observeRelease(
  stripeService: StripeService,
  semaphore: BoundedSemaphore,
  intentId: string,
  control?: PortInvocationControl,
): Promise<StripeReleaseObservation> {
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
      voided: false,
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

  const release = await semaphore.acquire();
  try {
    if (control) {
      await control.beforeInvoke();
    }

    let pi: unknown;
    try {
      pi = await stripeService.retrievePaymentIntent(targetIntentId);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      return {
        outcome: 'UNRESOLVED',
        intentId: targetIntentId,
        voided: false,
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
        voided: false,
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
        voided: false,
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

    let releasedAt: Date | undefined;
    if (
      typeof pi['canceled_at'] === 'number' &&
      Number.isFinite(pi['canceled_at']) &&
      pi['canceled_at'] > 0
    ) {
      const candidate = new Date(pi['canceled_at'] * 1000);
      if (Number.isFinite(candidate.getTime())) {
        releasedAt = candidate;
      }
    }

    let outcome: NormalizedProviderOutcome = 'UNRESOLVED';
    let voided = false;

    if (rawStatus === 'canceled') {
      outcome = 'CONFIRMED';
      voided = true;
    } else if (rawStatus === 'succeeded') {
      outcome = 'DEFINITIVE_FAILURE';
    } else if (
      rawStatus === 'processing' ||
      rawStatus === 'requires_action' ||
      rawStatus === 'requires_confirmation' ||
      rawStatus === 'requires_payment_method'
    ) {
      outcome = 'NONFINAL';
    }

    return {
      outcome,
      intentId: targetIntentId,
      releasedAt: voided ? releasedAt : undefined,
      rawStatus,
      voided,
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
    };
  } finally {
    release();
  }
}
