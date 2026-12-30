import Stripe from 'stripe';
import { StripePaymentAdapter } from '@/common/stripe-payment.adapter';
import { StripeService } from '@/common/stripe.service';
import { startStripeServer } from './stripe-server';

it('loses the SDK retry of a committed intent without creating another chargeable intent', async () => {
  const runId = 'disconnect';
  const server = await startStripeServer({ runId });
  try {
    const endpoint = new URL(server.origin);
    const sdk = new Stripe(server.applicationCredential, {
      protocol: 'http',
      host: endpoint.hostname,
      port: Number(endpoint.port),
    });
    const bookingIntentId = 'controlled';
    await server.selectFault(runId, {
      bookingIntentId,
      provider: 'STRIPE',
      purpose: 'PAYMENT_INTENT_CREATE',
      outcome: 'CREATE_COMMITTED_LOST_RESPONSE',
    });
    const create = () =>
      sdk.paymentIntents.create(
        {
          amount: 42000,
          currency: 'usd',
          capture_method: 'manual',
          metadata: { bookingIntentId },
        },
        { idempotencyKey: 'one-logical-request' },
      );
    await expect(create()).rejects.toMatchObject({ type: 'StripeConnectionError' });
    const ledger = await server.inspect(runId);
    expect(ledger.paymentIntents).toHaveLength(1);
    expect(ledger.sideEffectCount).toBe(1);
    expect(ledger.requestsReceived).toBe(2);
    const replay = await create();
    expect(replay.id).toBe(ledger.paymentIntents[0].id);
    expect((await server.inspect(runId)).sideEffectCount).toBe(1);
  } finally {
    await server.close();
  }
}, 30000);

it.each([
  ['CREATE_COMMITTED_LOST_RESPONSE', 'succeeded', 1],
  ['UNCOMMITTED_LOST_RESPONSE', 'requires_capture', 0],
] as const)(
  'sends one enrolled capture on %s and leaves the outcome for reconciliation',
  async (outcome, status, effects) => {
    const runId = 'capture-disconnect';
    const server = await startStripeServer({ runId });
    const previousUrl = process.env.STRIPE_API_URL;
    const previousKey = process.env.STRIPE_SECRET_KEY;
    try {
      process.env.STRIPE_API_URL = server.origin;
      process.env.STRIPE_SECRET_KEY = server.applicationCredential;
      const stripe = new StripeService();
      const gateway = new StripePaymentAdapter(stripe);
      const bookingIntentId = 'controlled';
      const intent = await stripe.createPaymentIntent(
        42000,
        'usd',
        undefined,
        { bookingIntentId },
        'create-key',
      );
      const held = await fetch(server.origin + '/v1/payment_intents/' + intent.id + '/confirm', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + server.applicationCredential },
        body: new URLSearchParams({ payment_method: 'pm_controlled' }),
      });
      expect(held.status).toBe(200);
      await held.arrayBuffer();
      const before = await server.inspect(runId);
      await server.selectFault(runId, {
        bookingIntentId,
        provider: 'STRIPE',
        purpose: 'CAPTURE',
        outcome,
      });
      const beforeInvoke = jest.fn().mockResolvedValue(undefined);
      const capture = () =>
        gateway.capturePayment(intent.id, 'capture-key', {
          beforeInvoke,
          operationId: 'capture-key',
          attemptId: 'attempt',
          claimFence: 1n,
        });
      await expect(capture()).rejects.toMatchObject({ type: 'StripeConnectionError' });
      expect(beforeInvoke).toHaveBeenCalledTimes(1);
      const after = await server.inspect(runId);
      expect(after.captureRequests).toBe(1);
      expect(after.sideEffectCount - before.sideEffectCount).toBe(effects);
      expect(after.paymentIntents[0].status).toBe(status);
    } finally {
      if (previousUrl === undefined) delete process.env.STRIPE_API_URL;
      else process.env.STRIPE_API_URL = previousUrl;
      if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = previousKey;
      await server.close();
    }
  },
  30000,
);
