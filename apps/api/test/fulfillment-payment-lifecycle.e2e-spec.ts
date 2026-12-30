import 'reflect-metadata';
import './fulfillment-harness/authorization-cases';
import './fulfillment-harness/supplier-cases';
import './fulfillment-harness/capture-cases';
import { withJournal } from './fulfillment-harness/journal-fixture';

it('[A21.cross-key] concurrent callers reserve one payment before Stripe dispatch', async () => {
  await withJournal(async ({ claims, client, intentId, newKey, operations }) => {
    const contenders = await Promise.all(
      ['first', 'second'].map(async (actorId) => {
        const idempotencyKeyId = await newKey();
        const claim = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId });
        if (!claim) return null;
        const reservation = await operations.reservePaymentAndIntentCreate(claim, {
          idempotencyKeyId,
          amount: 42000,
          currency: 'usd',
          stripeCustomerId: null,
          attemptNumber: 1,
        });
        return { claim, reservation };
      }),
    );
    const winners = contenders.filter((entry) => entry !== null);
    expect(winners).toHaveLength(1);
    const [{ reservation, claim }] = winners;
    const payments = await client.payment.findMany({ where: { bookingIntentId: intentId } });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      id: reservation.paymentId,
      status: 'RESERVED',
      stripePaymentIntentId: null,
      fulfillmentWorkflowId: claim.workflowId,
      amount: 42000,
      currency: 'usd',
    });
    expect(
      await client.providerOperation.count({
        where: { workflowId: claim.workflowId, purpose: 'PAYMENT_INTENT_CREATE' },
      }),
    ).toBe(1);
    expect(await claims.releaseClaim(claim)).toBe(true);
  });
}, 180000);

for (const variant of ['lost-intent', 'expired-key'] as const) {
  it(`[A21.${variant}] a new key cannot redispatch an unfinished intent`, async () => {
    await withJournal(async ({ claims, client, intentId, newKey, operations }) => {
      const actor = { kind: 'SAGA' as const, actorId: null };
      const first = await claims.acquireClaim(intentId, actor);
      if (!first) throw Error('Expected initial claim');
      const terms = { amount: 42000, currency: 'usd', stripeCustomerId: null, attemptNumber: 1 };
      const key = await newKey();
      const original = await operations.reservePaymentAndIntentCreate(first, {
        ...terms,
        idempotencyKeyId: key,
      });
      const dispatch = {
        operationId: original.operation.id,
        kind: 'DISPATCH' as const,
        requestFingerprint: 'sha256:intent',
      };
      const attempt = await operations.prepareAttempt(first, dispatch);
      if (variant === 'lost-intent') {
        const result = await operations.recordOutcome(first, {
          attemptId: attempt.id,
          outcome: 'UNRESOLVED',
          eventType: 'intent_create_timeout',
          providerObjectId: null,
          amount: null,
          currency: null,
          observedAt: new Date(),
          safeEvidence: null,
        });
        expect(result.kind).toBe('ADVANCED');
      } else {
        await client.idempotencyKey.update({
          where: { id: key },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
      }
      expect(await claims.releaseClaim(first)).toBe(true);
      const retry = await claims.acquireClaim(intentId, actor);
      if (!retry) throw Error('Expected retry claim');
      expect(retry.fence).toBeGreaterThan(first.fence);
      const replay = await operations.reservePaymentAndIntentCreate(retry, {
        ...terms,
        idempotencyKeyId: await newKey(),
      });
      expect(replay).toEqual(original);
      await expect(operations.prepareAttempt(retry, dispatch)).rejects.toThrow(
        /cannot be dispatched again/,
      );
      const payments = await client.payment.findMany({ where: { bookingIntentId: intentId } });
      expect(payments).toMatchObject([
        { id: original.paymentId, status: 'RESERVED', stripePaymentIntentId: null },
      ]);
      const journal = await client.providerOperation.findMany({
        where: { workflowId: retry.workflowId },
      });
      expect(journal).toMatchObject([
        {
          id: original.operation.id,
          purpose: 'PAYMENT_INTENT_CREATE',
          status: variant === 'lost-intent' ? 'UNRESOLVED' : 'PREPARED',
        },
      ]);
      expect(
        await client.providerAttempt.count({ where: { operationId: dispatch.operationId } }),
      ).toBe(1);
      expect(await claims.releaseClaim(retry)).toBe(true);
    });
  }, 180000);
}
