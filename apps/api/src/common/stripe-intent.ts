import { StripeService } from './stripe.service';
import {
  PortInvocationControl,
  StripeIntentObservation,
  StripeObservationLinkageFacts,
  NormalizedProviderOutcome,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { extractLinkage, isRecord, normalizeStatus } from './stripe-observation';

export async function observePaymentIntent(
  stripeService: StripeService,
  semaphore: BoundedSemaphore,
  intentId: string | null,
  control?: PortInvocationControl,
): Promise<StripeIntentObservation> {
  const observedAt = new Date();
  const emptyLinkage: StripeObservationLinkageFacts = {
    observedStripeCustomerId: null,
    observedBookingIntentId: null,
    observedPaymentId: null,
  };

  if (!intentId || typeof intentId !== 'string' || intentId.trim() === '') {
    return {
      outcome: 'UNRESOLVED',
      intentId: null,
      capturable: false,
      expiresAt: null,
      clientSecretPresent: false,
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
        capturable: false,
        expiresAt: null,
        clientSecretPresent: false,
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
        capturable: false,
        expiresAt: null,
        clientSecretPresent: false,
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
        capturable: false,
        expiresAt: null,
        clientSecretPresent: false,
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
    const currency =
      typeof pi['currency'] === 'string' && /^[A-Za-z]{3}$/.test(pi['currency'].trim())
        ? pi['currency'].trim().toLowerCase()
        : undefined;
    const clientSecretPresent =
      typeof pi['client_secret'] === 'string' && pi['client_secret'].trim() !== '';

    const amountCapturable =
      typeof pi['amount_capturable'] === 'number' &&
      Number.isSafeInteger(pi['amount_capturable']) &&
      pi['amount_capturable'] > 0
        ? pi['amount_capturable']
        : 0;

    const expiresAt = stripeService.extractAuthorizationExpiry(pi);
    const linkage = extractLinkage(pi);

    const evidenceObservedAt = new Date();
    const isUnexpired = expiresAt !== null && expiresAt.getTime() > evidenceObservedAt.getTime();
    const capturable =
      rawStatus === 'requires_capture' &&
      amount !== undefined &&
      currency !== undefined &&
      amountCapturable === amount &&
      isUnexpired;

    let outcome: NormalizedProviderOutcome = 'UNRESOLVED';
    if (amount === undefined || currency === undefined) {
      outcome = 'UNRESOLVED';
    } else if (rawStatus === 'requires_capture') {
      outcome = capturable ? 'CONFIRMED' : 'UNRESOLVED';
    } else if (rawStatus === 'succeeded') {
      const amountReceived =
        typeof pi['amount_received'] === 'number' && Number.isSafeInteger(pi['amount_received'])
          ? pi['amount_received']
          : 0;
      outcome = amountReceived === amount ? 'CONFIRMED' : 'UNRESOLVED';
    } else if (rawStatus === 'canceled') {
      outcome = 'DEFINITIVE_FAILURE';
    } else if (
      rawStatus === 'processing' ||
      rawStatus === 'requires_action' ||
      rawStatus === 'requires_confirmation' ||
      rawStatus === 'requires_payment_method'
    ) {
      outcome = 'NONFINAL';
    }

    const observation: StripeIntentObservation = {
      outcome,
      intentId: targetIntentId,
      status: normalizeStatus(rawStatus),
      rawStatus,
      amount,
      currency,
      capturable,
      expiresAt,
      clientSecretPresent,
      observedAt: evidenceObservedAt,
      provenance: {
        provider: 'STRIPE',
        source: 'AUTHORITATIVE_READ',
        observedAt: evidenceObservedAt,
        attemptId: control?.attemptId,
        operationId: control?.operationId,
        claimFence: control?.claimFence,
        rawStatus,
      },
      linkage,
    };
    // Only a resumable checkout needs the secret. Keep it out of serialized evidence
    // and object spreads. PaymentService verifies the caller and reserved terms.
    const secret = pi['client_secret'];
    const prefix = targetIntentId + '_secret_';
    if (
      outcome === 'NONFINAL' &&
      ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(rawStatus) &&
      linkage.observedBookingIntentId &&
      linkage.observedPaymentId &&
      targetIntentId.startsWith('pi_') &&
      typeof secret === 'string' &&
      secret.startsWith(prefix) &&
      /^[A-Za-z0-9_-]+$/.test(secret.slice(prefix.length))
    ) {
      Object.defineProperty(observation, 'clientSecret', { value: secret, enumerable: false });
    }
    return observation;
  } finally {
    release();
  }
}
