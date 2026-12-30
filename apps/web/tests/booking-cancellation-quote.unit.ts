import assert from 'node:assert/strict';
import test from 'node:test';
import { canRequestCancellationQuote } from '../components/bookings/cancellation-quote';

const now = Date.parse('2027-01-01T00:00:00Z');
const upcoming = {
  status: 'CONFIRMED',
  paymentStatus: 'SUCCEEDED',
  pnrReference: 'TEST001',
  departureAt: '2027-02-01T00:00:00Z',
  cancellation: {
    deadline: null,
    refundable: false,
    airlineRefundAmount: null,
    customerRefundAmount: null,
  },
};

test('a paid future booking can request its first quote before the supplier sets a deadline', () => {
  assert.equal(canRequestCancellationQuote(upcoming, now), true);
});

test('a known deadline remains authoritative, including malformed or expired values', () => {
  for (const deadline of ['2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z', 'invalid', '']) {
    assert.equal(
      canRequestCancellationQuote({ ...upcoming, cancellation: { deadline } }, now),
      false,
    );
  }
  const cancellation = { deadline: '2027-01-02T00:00:00Z' };
  assert.equal(canRequestCancellationQuote({ ...upcoming, cancellation }, now), true);
  assert.equal(
    canRequestCancellationQuote({ ...upcoming, cancellation, status: 'FAILED' }, now),
    false,
  );
});

test('initial quote eligibility requires a paid, confirmed, upcoming reservation', () => {
  for (const change of [
    { status: 'PROCESSING' },
    { status: 'CANCELLED_PENDING_REFUND' },
    { paymentStatus: 'FAILED' },
    { paymentStatus: null },
    { pnrReference: null },
    { departureAt: null },
    { departureAt: '2027-01-01T00:00:00Z' },
    { cancellation: { deadline: null, customerRefundAmount: '0.00' } },
  ]) {
    assert.equal(canRequestCancellationQuote({ ...upcoming, ...change }, now), false);
  }
});
