import Stripe from 'stripe';
import {
  PaymentAuthorizationStatus,
  StripeObservationLinkageFacts,
} from '@/payment-fulfillment/ports';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractLinkage(pi: unknown): StripeObservationLinkageFacts {
  if (!isRecord(pi)) {
    return {
      observedStripeCustomerId: null,
      observedBookingIntentId: null,
      observedPaymentId: null,
    };
  }

  let observedStripeCustomerId: string | null = null;
  const rawCustomer = pi['customer'];
  if (typeof rawCustomer === 'string' && rawCustomer.trim() !== '') {
    observedStripeCustomerId = rawCustomer.trim();
  } else if (
    isRecord(rawCustomer) &&
    typeof rawCustomer['id'] === 'string' &&
    rawCustomer['id'].trim() !== ''
  ) {
    if (rawCustomer['deleted'] === true) {
      observedStripeCustomerId = null;
    } else {
      observedStripeCustomerId = rawCustomer['id'].trim();
    }
  }

  let observedBookingIntentId: string | null = null;
  let observedPaymentId: string | null = null;
  const rawMetadata = pi['metadata'];
  if (isRecord(rawMetadata)) {
    if (
      typeof rawMetadata['bookingIntentId'] === 'string' &&
      rawMetadata['bookingIntentId'].trim() !== ''
    ) {
      observedBookingIntentId = rawMetadata['bookingIntentId'].trim();
    }
    if (typeof rawMetadata['paymentId'] === 'string' && rawMetadata['paymentId'].trim() !== '') {
      observedPaymentId = rawMetadata['paymentId'].trim();
    }
  }

  return {
    observedStripeCustomerId,
    observedBookingIntentId,
    observedPaymentId,
  };
}

export function isDefinitiveStripeError(err: unknown): boolean {
  if (!isRecord(err)) {
    return false;
  }
  if (
    err instanceof Stripe.errors.StripeCardError ||
    err instanceof Stripe.errors.StripeInvalidRequestError
  ) {
    return true;
  }
  const type = typeof err['type'] === 'string' ? err['type'] : '';
  const raw = isRecord(err['raw']) ? err['raw'] : null;
  const rawType = raw && typeof raw['type'] === 'string' ? raw['type'] : '';
  const code = typeof err['code'] === 'string' ? err['code'] : '';
  if (
    type === 'StripeCardError' ||
    type === 'card_error' ||
    rawType === 'card_error' ||
    code === 'card_declined' ||
    type === 'StripeInvalidRequestError' ||
    type === 'invalid_request_error' ||
    rawType === 'invalid_request_error'
  ) {
    return true;
  }
  return false;
}
export function normalizeStatus(rawStatus: string): PaymentAuthorizationStatus {
  switch (rawStatus) {
    case 'requires_capture':
      return 'authorized';
    case 'succeeded':
      return 'captured';
    case 'canceled':
      return 'voided';
    case 'requires_payment_method':
      return 'invalid';
    case 'processing':
    case 'requires_action':
    case 'requires_confirmation':
      return 'nonfinal';
    default:
      return 'invalid';
  }
}
