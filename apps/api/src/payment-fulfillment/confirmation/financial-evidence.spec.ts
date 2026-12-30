import { mayCapture, mayOrder, paidInFull, nextCheck } from './financial-evidence';

const payment = {
  id: 'pay',
  bookingIntentId: 'trip',
  stripePaymentIntentId: 'pi_one',
  amount: 12500,
  currency: 'usd',
  stripeCustomerId: 'cus_1',
};
const hold = {
  intentId: 'pi_one',
  amount: 12500,
  currency: 'USD',
  capturable: true,
  expiresAt: new Date(300000),
  rawStatus: 'requires_capture',
  linkage: {
    observedPaymentId: 'pay',
    observedBookingIntentId: 'trip',
    observedStripeCustomerId: 'cus_1',
  },
};

it('requires linked manual authorization with enough time to place the order', () => {
  expect(mayOrder(payment, hold, 1000, 180000)).toBe(true);
  for (const change of [
    { amount: 12000 },
    { currency: 'EUR' },
    { capturable: false },
    { expiresAt: null },
    { expiresAt: new Date(181000) },
    { linkage: { ...hold.linkage, observedPaymentId: 'other' } },
    { rawStatus: 'processing' },
  ])
    expect(mayOrder(payment, { ...hold, ...change }, 1000, 180000)).toBe(false);
});

it('allows capture inside the pre-order margin only for a live linked hold', () => {
  expect(mayOrder(payment, hold, 299999, 180000)).toBe(false);
  expect(mayCapture(payment, hold, 299999)).toBe(true);
  expect(mayCapture(payment, hold, 300000)).toBe(false);
  expect(mayCapture(payment, { ...hold, intentId: 'other' }, 299999)).toBe(false);
});

it('requires the trusted amount and currency on the very same intent', () => {
  const capture = { intentId: 'pi_one', capturedAmount: 12500, currency: 'USD', succeeded: true };
  expect(paidInFull(payment, capture)).toBe(true);
  for (const change of [
    { capturedAmount: 0 },
    { intentId: 'pi_two' },
    { currency: 'EUR' },
    { succeeded: false },
  ]) {
    expect(paidInFull(payment, { ...capture, ...change })).toBe(false);
  }
});

it('continues checking after escalation without moving the first uncertainty', () => {
  const first = new Date(1000);
  expect(nextCheck(first, 1000, 0).nextReconcileAt).toEqual(first);
  expect(nextCheck(first, 900999, 10).escalatedAt).toBeNull();
  expect(nextCheck(first, 901000, 10).escalatedAt).toEqual(new Date(901000));
  expect(nextCheck(first, 1201000, 11).nextReconcileAt.getTime()).toBeGreaterThan(1201000);
});

it('schedules intervention before expiry and keeps polling after that deadline', () => {
  const first = new Date(1000);
  const expiry = new Date(300000);
  expect(nextCheck(first, 119999, 8, expiry, 180000)).toEqual({
    nextReconcileAt: new Date(120000),
    escalatedAt: null,
  });
  expect(nextCheck(first, 120000, 8, expiry, 180000)).toEqual({
    nextReconcileAt: new Date(180000),
    escalatedAt: new Date(120000),
  });
  expect(nextCheck(first, 1000, 0, new Date(100), 180000).escalatedAt).toEqual(first);
});
