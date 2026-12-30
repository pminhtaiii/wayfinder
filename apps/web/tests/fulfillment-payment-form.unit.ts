import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paymentState, authorizeCard } from '../components/checkout/payment-state';

test('a captured payment alone never confirms the booking on reload', () => {
  assert.equal(paymentState('SUCCEEDED', 'PROCESSING'), 'pending');
  assert.equal(paymentState('AUTHORIZED', 'CONFIRMED'), 'pending');
  assert.equal(paymentState('SUCCEEDED', 'CONFIRMED'), 'confirmed');
  assert.equal(paymentState('FAILED', 'AWAITING_PAYMENT'), 'failed');
});

test('only a manual hold permits confirmation, never a decline or unknown result', async () => {
  const element = {};
  for (const [status, expected] of [
    ['requires_capture', 'authorized'],
    ['requires_payment_method', 'failed'],
    ['processing', 'pending'],
    ['succeeded', 'pending'],
  ]) {
    const client = {
      async confirmCardPayment(secret: string, options: { payment_method: { card: object } }) {
        assert.equal(secret, 'opaque');
        assert.equal(options.payment_method.card, element);
        return { paymentIntent: { status } };
      },
    };
    assert.equal(await authorizeCard(client, 'opaque', element), expected);
  }
  assert.equal(
    await authorizeCard(
      {
        async confirmCardPayment() {
          throw Error('lost response');
        },
      },
      'opaque',
      element,
    ),
    'pending',
  );
});
