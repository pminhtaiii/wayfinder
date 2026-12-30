import type { Payment } from '@prisma/client';
import type { StripeIntentObservation, StripeCaptureObservation } from '../ports';

type Expected = Pick<
  Payment,
  'id' | 'bookingIntentId' | 'stripePaymentIntentId' | 'stripeCustomerId' | 'amount' | 'currency'
>;

type Hold = Pick<
  StripeIntentObservation,
  'capturable' | 'rawStatus' | 'intentId' | 'amount' | 'currency' | 'expiresAt' | 'linkage'
>;

export function linkedExpiry(payment: Expected, hold: Hold): Date | null {
  return (
    payment.stripePaymentIntentId &&
    hold.intentId === payment.stripePaymentIntentId &&
    hold.capturable &&
    hold.rawStatus === 'requires_capture' &&
    hold.amount === payment.amount &&
    hold.currency?.toLowerCase() === payment.currency.toLowerCase() &&
    hold.linkage.observedBookingIntentId === payment.bookingIntentId &&
    hold.linkage.observedPaymentId === payment.id &&
    hold.linkage.observedStripeCustomerId === payment.stripeCustomerId &&
    hold.expiresAt &&
    Number.isFinite(hold.expiresAt.getTime())
  )
    ? (hold.expiresAt ?? null)
    : null;
}

export function mayOrder(payment: Expected, hold: Hold, now: number, margin: number): boolean {
  const expiry = linkedExpiry(payment, hold);
  return (
    Number.isSafeInteger(margin) && margin > 0 && expiry !== null && expiry.getTime() > now + margin
  );
}

export function mayCapture(payment: Expected, hold: Hold, now: number): boolean {
  const expiry = linkedExpiry(payment, hold);
  return expiry !== null && expiry.getTime() > now;
}

export function paidInFull(
  payment: Expected,
  capture: Pick<StripeCaptureObservation, 'intentId' | 'capturedAmount' | 'currency' | 'succeeded'>,
) {
  return (
    capture.succeeded &&
    capture.intentId === payment.stripePaymentIntentId &&
    capture.capturedAmount === payment.amount &&
    capture.currency?.toLowerCase() === payment.currency.toLowerCase()
  );
}

export function recoveryMarginMs(): number | null {
  const value = Number(process.env.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function nextCheck(
  first: Date,
  now: number,
  checks: number,
  expiresAt?: Date | null,
  marginMs = 0,
) {
  const deadline = Math.max(
    first.getTime(),
    Math.min(first.getTime() + 900000, (expiresAt?.getTime() ?? Infinity) - marginMs),
  );
  const delay = checks === 0 ? 0 : Math.min(60000, 1000 * 2 ** Math.min(checks - 1, 6));
  return {
    escalatedAt: now >= deadline ? new Date(deadline) : null,
    nextReconcileAt: new Date(now < deadline ? Math.min(deadline, now + delay) : now + delay),
  };
}
