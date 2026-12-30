import { createHmac, randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { AuditService } from '@/audit/audit.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentRefundService } from '@/payment/payment-refund.service';
import { PaymentWebhookController } from '@/payment/payment-webhook.controller';
import { PaymentWebhookService } from '@/payment/payment-webhook.service';
import { PrismaService } from '@/prisma/prisma.service';
import { withJournal } from './journal-fixture';

type Journal = Parameters<Parameters<typeof withJournal>[0]>[0];

async function prepareAuthorization({ claims, operations, intentId, newKey }: Journal) {
  const claim = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null });
  if (!claim) throw Error('Expected a new workflow');
  const key = await newKey();
  const terms = { amount: 42000, currency: 'usd', stripeCustomerId: null, attemptNumber: 1 };
  const reservation = await operations.reservePaymentAndIntentCreate(claim, {
    ...terms,
    idempotencyKeyId: key,
  });
  const attempt = await operations.prepareAttempt(claim, {
    operationId: reservation.operation.id,
    kind: 'DISPATCH',
    requestFingerprint: 'sha256:create',
  });
  const pi = 'pi_' + randomUUID().replaceAll('-', '');
  const created = await operations.recordOutcome(claim, {
    attemptId: attempt.id,
    outcome: 'CONFIRMED',
    eventType: 'intent_created',
    providerObjectId: pi,
    amount: terms.amount,
    currency: terms.currency,
    observedAt: new Date(),
    safeEvidence: null,
  });
  expect(created.kind).toBe('ADVANCED');
  const auth = await operations.getOrCreateOperation(claim, {
    provider: 'STRIPE',
    purpose: 'AUTHORIZATION',
    logicalSequence: 1,
    paymentId: reservation.paymentId,
  });
  const dispatch = {
    operationId: auth.id,
    kind: 'DISPATCH' as const,
    requestFingerprint: 'sha256:authorization',
  };
  const prepared = await operations.prepareAttempt(claim, dispatch);
  expect(await claims.releaseClaim(claim)).toBe(true);
  return { claim, key, terms, reservation, pi, dispatch, prepared };
}

async function withIngress(
  client: Journal['client'],
  check: (send: (id: string, type: string, age?: number) => Promise<number>) => Promise<void>,
  pi: string,
  fault: string,
) {
  const secret = randomUUID();
  const environment = jest.replaceProperty(process, 'env', {
    ...process.env,
    STRIPE_SECRET_KEY: randomUUID(),
    STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_API_URL: 'http://127.0.0.1:1',
  });
  try {
    const module = await Test.createTestingModule({
      controllers: [PaymentWebhookController],
      providers: [
        PaymentWebhookService,
        StripeService,
        AuditService,
        { provide: PrismaService, useValue: client },
        { provide: PaymentRefundService, useValue: {} },
      ],
    }).compile();
    const app = module.createNestApplication({ rawBody: true, logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const url = (await app.getUrl()) + '/payments/webhook';
      await check(async (id, type, age = 0) => {
        const now = Math.floor(Date.now() / 1000);
        const status =
          type === 'succeeded'
            ? 'succeeded'
            : type === 'payment_failed'
              ? 'requires_payment_method'
              : 'requires_capture';
        const body = JSON.stringify({
          id,
          object: 'event',
          type: 'payment_intent.' + type,
          created: now - age,
          data: {
            object: { id: pi, object: 'payment_intent', amount: 42000, currency: 'usd', status },
          },
        });
        const timestamp = now - (fault === 'stale-signature' ? 600 : 0);
        const signature = createHmac('sha256', fault === 'bad-signature' ? randomUUID() : secret)
          .update(timestamp + '.' + body)
          .digest('hex');
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': 't=' + timestamp + ',v1=' + signature,
          },
          body,
        });
        const result = await response.json();
        if (response.ok) expect(result).toEqual({ received: true });
        else
          expect(result).toMatchObject({
            message: expect.stringContaining('signature verification failed'),
          });
        return response.status;
      });
    } finally {
      await app.close();
    }
  } finally {
    environment.restore();
  }
}

for (const variant of [
  'A09.duplicate',
  'A09.delayed',
  'A09.out-of-order',
  'A09.bad-signature',
  'A09.stale-signature',
  'A21.late-authorization',
  'A21.declined',
]) {
  it(
    '[' + variant + '] verify signed ingress and preserve workflow ownership',
    async () => {
      await withJournal(async (journal) => {
        const { client } = journal;
        const { claim, pi, reservation } = await prepareAuthorization(journal);
        const invalid = variant.endsWith('-signature');
        const declined = variant === 'A21.declined';
        const older = variant === 'A09.out-of-order';
        const event = 'evt_' + randomUUID();
        const type = declined ? 'payment_failed' : 'amount_capturable_updated';
        const where = { id: claim.workflowId };
        const before = await client.fulfillmentWorkflow.findUniqueOrThrow({ where });
        await withIngress(
          client,
          async (send) => {
            if (older) expect(await send(event + 'later', 'succeeded')).toBe(200);
            const age = older || variant === 'A09.delayed' ? 3600 : 0;
            expect(await send(event, type, age)).toBe(invalid ? 400 : 200);
            if (variant === 'A09.duplicate') {
              const queued = await client.fulfillmentWorkflow.findUniqueOrThrow({ where });
              expect(await send(event, type)).toBe(200);
              expect(await client.fulfillmentWorkflow.findUniqueOrThrow({ where })).toEqual(queued);
            }
          },
          pi,
          variant.split('.')[1],
        );
        const events = await client.paymentEvent.findMany({
          where: { paymentId: reservation.paymentId, source: 'WEBHOOK' },
          orderBy: { id: 'asc' },
        });
        expect(events).toHaveLength(invalid ? 0 : older ? 2 : 1);
        if (!invalid)
          expect(events.at(-1)).toMatchObject({
            stripeEventId: event,
            eventType: 'payment_intent.' + type,
            previousStatus: 'CREATED',
            newStatus: 'CREATED',
            evidenceKind: 'WEBHOOK',
          });
        if (older) expect(events[0].eventType).toBe('payment_intent.succeeded');
        const after = await client.fulfillmentWorkflow.findUniqueOrThrow({ where });
        if (invalid) expect(after).toEqual(before);
        else if (!declined)
          expect(after).toMatchObject({
            firstUncertainAt: expect.any(Date),
            nextReconcileAt: expect.any(Date),
          });
        expect(after).toMatchObject({ state: 'AUTHORIZING', fence: claim.fence, ownerToken: null });
        expect(
          await client.payment.findUniqueOrThrow({ where: { id: reservation.paymentId } }),
        ).toMatchObject({ status: 'CREATED', stripePaymentIntentId: pi });
        expect(
          await client.providerOperation.count({
            where: { workflowId: claim.workflowId, purpose: { in: ['ORDER_CREATE', 'CAPTURE'] } },
          }),
        ).toBe(0);
      });
    },
    180000,
  );
}

for (const variant of ['A09.double-submit', 'A09.expired-key', 'A21.prepared']) {
  it(
    '[' + variant + '] retain one authorization attempt across claim handoff',
    async () => {
      await withJournal(async (journal) => {
        const { client, claims, intentId, newKey, operations } = journal;
        const { claim, key, terms, reservation, dispatch, prepared } =
          await prepareAuthorization(journal);
        const expired = variant === 'A09.expired-key';
        if (expired)
          await client.idempotencyKey.update({
            where: { id: key },
            data: { expiresAt: new Date(Date.now() - 1000) },
          });
        const contender = () =>
          claims.acquireClaim(intentId, {
            kind: variant === 'A21.prepared' ? 'RECOVERY' : 'SAGA',
            actorId: null,
          });
        const contenders =
          variant === 'A09.double-submit'
            ? await Promise.all([contender(), contender()])
            : [await contender()];
        const winners = contenders.filter((value) => value !== null);
        expect(winners).toHaveLength(1);
        const retry = winners[0];
        if (!retry) throw Error('Expected a single new owner');
        expect(retry.fence).toBeGreaterThan(claim.fence);
        expect(
          await operations.reservePaymentAndIntentCreate(retry, {
            ...terms,
            idempotencyKeyId: expired ? await newKey() : key,
          }),
        ).toEqual(reservation);
        const authorization = {
          paymentId: reservation.paymentId,
          logicalSequence: terms.attemptNumber,
          requestFingerprint: dispatch.requestFingerprint,
        };
        await expect(operations.ensureAuthorizationPrepared(claim, authorization)).rejects.toThrow(
          /claim is no longer active/,
        );
        await expect(
          operations.ensureAuthorizationPrepared(retry, authorization),
        ).resolves.toMatchObject({
          id: dispatch.operationId,
          paymentId: reservation.paymentId,
          purpose: 'AUTHORIZATION',
        });
        await expect(operations.prepareAttempt(retry, dispatch)).rejects.toThrow(
          /cannot be dispatched again/,
        );
        expect(
          await client.providerAttempt.findMany({ where: { operationId: dispatch.operationId } }),
        ).toMatchObject([{ id: prepared.id, status: 'PREPARED', claimFence: claim.fence }]);
        expect(
          await client.providerOperation.count({ where: { workflowId: claim.workflowId } }),
        ).toBe(2);
        expect(await client.payment.count({ where: { bookingIntentId: intentId } })).toBe(1);
        expect(await claims.releaseClaim(retry)).toBe(true);
      });
    },
    180000,
  );
}
