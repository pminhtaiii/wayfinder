import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { JwtStrategy } from '@/auth/strategies/jwt.strategy';
import { CacheService } from '@/cache/cache.service';
import { AdminReconciliationController } from '@/payment/admin-reconciliation.controller';
import { AuditService } from '@/audit/audit.service';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { PaymentFulfillmentSaga } from '@/payment-fulfillment/payment-fulfillment.saga';
import { FULFILLMENT_GATEWAY_PORT, PAYMENT_GATEWAY_PORT } from '@/payment-fulfillment/ports';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { PrismaService } from '@/prisma/prisma.service';
import { withJournal } from './fulfillment-harness/journal-fixture';
import { withWorker } from './fulfillment-harness/reconciliation-worker';

for (const phase of ['prepared', 'sent'] as const) {
  it(`[A10.${phase}-restart] a fresh worker reads the provider before advancing`, async () => {
    const sent = phase === 'sent';
    await withWorker(
      sent ? 'sent' : 'capture',
      async ({ client, operationId, previous, first, workflow, ledger, attempts, sweepAt }) => {
        expect(await workflow()).toMatchObject({
          firstUncertainAt: null,
          currentCheckpoint: 'duffel_order_created',
        });
        expect(await attempts()).toMatchObject([{ kind: 'DISPATCH', status: 'PREPARED' }]);
        const before = await ledger();
        await sweepAt(100);
        expect(await workflow()).toMatchObject({
          firstUncertainAt: first,
          currentCheckpoint: sent ? 'captured' : 'duffel_order_created',
        });
        expect(await attempts()).toMatchObject([
          { kind: 'DISPATCH', status: 'PREPARED' },
          { kind: 'RECONCILIATION', status: sent ? 'CONFIRMED' : 'UNRESOLVED' },
        ]);
        expect(await client.paymentEvent.count({ where: { id: previous.paymentEventId } })).toBe(1);
        expect(
          await client.paymentEvent.findFirstOrThrow({
            where: { providerOperationId: operationId },
          }),
        ).toMatchObject({
          eventType: 'capture_reconciled',
          outcomeClass: sent ? 'CONFIRMED' : 'UNRESOLVED',
        });
        expect(await ledger()).toMatchObject({
          captureRequests: sent ? 1 : 0,
          sideEffectCount: before.sideEffectCount,
          requestsReceived: before.requestsReceived + 1,
        });
      },
    );
  }, 180000);
}

it('[A13.backoff] only due reads run and polling remains bounded after escalation', async () => {
  await withWorker('capture', async ({ sweepAt, workflow, at, attempts, ledger, first }) => {
    const before = await ledger();
    for (const [time, next] of [
      [0, 1000],
      [999, 1000],
      [1000, 3000],
      [3000, 7000],
      [899999, 900000],
      [900000, 960000],
      [960000, 1020000],
    ]) {
      await sweepAt(time);
      expect(await workflow()).toMatchObject({
        firstUncertainAt: first,
        nextReconcileAt: at(next),
      });
    }
    expect((await attempts()).filter((a) => a.kind === 'RECONCILIATION')).toHaveLength(6);
    expect(await ledger()).toMatchObject({
      requestsReceived: before.requestsReceived + 6,
      sideEffectCount: before.sideEffectCount,
      captureRequests: 0,
    });
  });
}, 180000);

for (const variant of ['escalation', 'early-expiry'] as const) {
  it(`[A13.${variant}] escalation preserves the original uncertainty and does not authorize a charge`, async () => {
    const early = variant === 'early-expiry';
    const threshold = early ? 300000 : 900000;
    await withWorker(
      'capture',
      async ({ id, service, sweepAt, first, at, expiry, workflow, ledger }) => {
        const before = await ledger();
        await sweepAt(0);
        await sweepAt(threshold - 1);
        expect(await workflow()).toMatchObject({
          firstUncertainAt: first,
          escalatedAt: null,
          nextReconcileAt: at(threshold),
        });
        await sweepAt(threshold);
        expect(await service.list()).toMatchObject([
          {
            id,
            firstUncertainAt: first,
            escalatedAt: at(threshold),
            authorizationExpiresAt: expiry,
            nextReconcileAt: at(threshold + 60000),
            state: 'CAPTURE_UNCERTAIN',
          },
        ]);
        expect(await ledger()).toMatchObject({
          captureRequests: 0,
          sideEffectCount: before.sideEffectCount,
          requestsReceived: before.requestsReceived + 3,
        });
      },
      early ? 1500000 : 0,
    );
  }, 180000);
}

for (const variant of ['late-resolution', 'still-unknown'] as const) {
  it(`[A14.${variant}] polling preserves history and requires evidence before closing a case`, async () => {
    await withWorker(
      'release',
      async ({
        client,
        id,
        paymentId,
        bookingId,
        operationId,
        service,
        sweepAt,
        release,
        at,
        expiry,
        first,
        ledger,
        workflow,
      }) => {
        await sweepAt(900000);
        expect(await service.list()).toMatchObject([{ id, escalatedAt: at(900000) }]);
        const resolved = variant === 'late-resolution';
        if (resolved) await release();
        const before = await ledger();
        await sweepAt(960000);
        expect(await ledger()).toMatchObject({
          sideEffectCount: before.sideEffectCount,
          requestsReceived: before.requestsReceived + 1,
        });
        expect(
          await client.paymentEvent.findMany({
            where: { providerOperationId: operationId },
            orderBy: { id: 'asc' },
          }),
        ).toMatchObject([
          { eventType: 'release_unknown', outcomeClass: 'UNRESOLVED' },
          { eventType: 'authorization_release_observed', outcomeClass: 'UNRESOLVED' },
          {
            eventType: 'authorization_release_observed',
            outcomeClass: resolved ? 'CONFIRMED' : 'UNRESOLVED',
          },
        ]);
        expect(
          await client.auditLog.count({
            where: { resourceId: id, action: 'fulfillment_reconcile' },
          }),
        ).toBe(2);
        expect(
          await client.auditLog.count({
            where: { resourceId: id, action: 'fulfillment_compensated' },
          }),
        ).toBe(resolved ? 1 : 0);
        expect(await client.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
          status: resolved ? 'CANCELLED' : 'AUTHORIZED',
        });
        expect(await client.booking.findUniqueOrThrow({ where: { id: bookingId } })).toMatchObject({
          status: resolved ? 'FAILED' : 'PROCESSING',
        });
        expect(await workflow()).toMatchObject({
          firstUncertainAt: first,
          state: resolved ? 'DEFINITIVE_FAILURE' : 'COMPENSATING',
        });
        expect(await service.list()).toMatchObject(
          resolved
            ? []
            : [
                {
                  id,
                  firstUncertainAt: first,
                  escalatedAt: at(900000),
                  lastReconciledAt: at(960000),
                  authorizationExpiresAt: expiry,
                },
              ],
        );
      },
    );
  }, 180000);
}

it('[A11.takeover-late-response] expired claim retains evidence but cannot advance the payment', async () => {
  await withJournal(async ({ client, intentId, newKey, claims, operations }) => {
    const first = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null }, 5000);
    if (!first) throw Error('Expected first claim');
    const reservation = await operations.reservePaymentAndIntentCreate(first, {
      idempotencyKeyId: await newKey(),
      amount: 42000,
      currency: 'usd',
      attemptNumber: 1,
      stripeCustomerId: null,
    });
    const operation = await client.providerOperation.findFirstOrThrow({
      where: { workflowId: first.workflowId, purpose: 'PAYMENT_INTENT_CREATE' },
    });
    const attempt = await operations.prepareAttempt(first, {
      operationId: operation.id,
      kind: 'DISPATCH',
      requestFingerprint: 'sha256:late',
    });
    await client.$executeRaw`SELECT pg_sleep(5.1)`;
    const successor = await claims.acquireClaim(intentId, { kind: 'RECOVERY', actorId: null });
    if (!successor) throw Error('Expected takeover');
    expect(successor.fence).toBeGreaterThan(first.fence);
    expect(
      await operations.recordOutcome(first, {
        attemptId: attempt.id,
        providerObjectId: 'pi_controlled',
        outcome: 'CONFIRMED',
        amount: 42000,
        currency: 'usd',
        observedAt: new Date(),
        safeEvidence: null,
        eventType: 'late_intent',
      }),
    ).toMatchObject({ kind: 'EVIDENCE_ONLY' });
    expect(await client.paymentEvent.count({ where: { providerAttemptId: attempt.id } })).toBe(1);
    expect(
      await client.payment.findUniqueOrThrow({ where: { id: reservation.paymentId } }),
    ).toMatchObject({ status: 'RESERVED', stripePaymentIntentId: null });
    await expect(
      operations.prepareAttempt(successor, {
        operationId: operation.id,
        kind: 'DISPATCH',
        requestFingerprint: 'sha256:late',
      }),
    ).rejects.toThrow(/cannot be dispatched again/);
    expect(await claims.releaseClaim(successor)).toBe(true);
  });
}, 180000);

type Journal = Parameters<Parameters<typeof withJournal>[0]>[0];

for (const variant of ['forbidden', 'unsupported-actions'] as const) {
  it(`[A15.${variant}] only authorized queue operations are exposed`, async () => {
    await withJournal(async (journal) => {
      const { client, intentId } = journal;
      const workflow = await client.fulfillmentWorkflow.create({
        data: { bookingIntentId: intentId, firstUncertainAt: new Date() },
      });
      const { userId } = await client.bookingIntent.findUniqueOrThrow({ where: { id: intentId } });
      await withReconciliation(journal, async (service, actorId) => {
        const module = await Test.createTestingModule({
          controllers: [AdminReconciliationController],
          providers: [
            JwtStrategy,
            { provide: CacheService, useValue: { get: async () => null } },
            { provide: PrismaService, useValue: client },
            { provide: FulfillmentReconciliationService, useValue: service },
          ],
        }).compile();
        const app = module.createNestApplication({ logger: false });
        const previous = process.env.JWT_SECRET_CURRENT;
        const secret = randomUUID();
        process.env.JWT_SECRET_CURRENT = secret;
        try {
          await app.listen(0, '127.0.0.1');
          const api = request(app.getHttpServer());
          const auth = (id: string) =>
            'Bearer ' + new JwtService({ secret }).sign({ id }, { expiresIn: 120 });
          const root = '/admin/booking-reconciliation';
          const detail = root + '/' + workflow.id;
          if (variant === 'forbidden') {
            await api.get(root).expect(401);
            const customer = auth(userId);
            await api.get(root).set('Authorization', customer).expect(403);
            await api.get(detail).set('Authorization', customer).expect(403);
            await api
              .post(detail + '/reconcile')
              .set('Authorization', customer)
              .expect(403);
          } else {
            const admin = auth(actorId);
            const result = await api.get(root).set('Authorization', admin).expect(200);
            expect(result.body).toMatchObject([{ id: workflow.id }]);
            const row = await api.get(detail).set('Authorization', admin).expect(200);
            expect(row.body).toMatchObject({ id: workflow.id, operations: [] });
            expect(row.body).not.toHaveProperty('ownerToken');
            for (const action of ['force', 'retry', 'release', 'cancel', 'refund', 'close']) {
              await api
                .post(detail + '/' + action)
                .set('Authorization', admin)
                .expect(404);
            }
          }
          expect(
            await client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } }),
          ).toEqual(workflow);
          expect(await client.providerOperation.count({ where: { workflowId: workflow.id } })).toBe(
            0,
          );
          expect(await client.auditLog.count({ where: { resourceId: workflow.id } })).toBe(0);
        } finally {
          if (previous === undefined) delete process.env.JWT_SECRET_CURRENT;
          else process.env.JWT_SECRET_CURRENT = previous;
          await app.close();
        }
      });
    });
  }, 180000);
}

async function withReconciliation(
  { client, claims, operations }: Journal,
  check: (service: FulfillmentReconciliationService, actorId: string) => Promise<void>,
) {
  const actor = await client.user.create({
    data: { role: 'ADMIN', email: 'operator@example.invalid', password: 'disabled' },
  });
  const module = await Test.createTestingModule({
    providers: [
      FulfillmentReconciliationService,
      AuditService,
      { provide: PrismaService, useValue: client },
      { provide: FulfillmentWorkflowRepository, useValue: claims },
      { provide: ProviderOperationService, useValue: operations },
      // Any attempted external dispatch must fail this test.
      { provide: PaymentFulfillmentSaga, useValue: {} },
      { provide: PAYMENT_GATEWAY_PORT, useValue: {} },
      { provide: FULFILLMENT_GATEWAY_PORT, useValue: {} },
    ],
  }).compile();
  try {
    await check(module.get(FulfillmentReconciliationService), actor.id);
  } finally {
    await module.close();
  }
}

it('[A12.operator-race] an operator cannot advance a workflow held by the sweeper', async () => {
  await withJournal(async (journal) => {
    const { client, claims, operations, intentId, newKey } = journal;
    const initial = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null });
    if (!initial) throw Error('Expected initial claim');
    await operations.reservePaymentAndIntentCreate(initial, {
      idempotencyKeyId: await newKey(),
      amount: 42000,
      currency: 'usd',
      attemptNumber: 1,
      stripeCustomerId: null,
    });
    const id = initial.workflowId;
    await client.fulfillmentWorkflow.update({
      where: { id },
      data: { firstUncertainAt: new Date() },
    });
    expect(await claims.releaseClaim(initial)).toBe(true);

    await withReconciliation(journal, async (service, actorId) => {
      // Interleave the operator after PostgreSQL grants the sweeper its lease.
      // Both requests still use the actual claim query and audit writer.
      const acquire = claims.acquireClaim.bind(claims);
      const spy = jest.spyOn(claims, 'acquireClaim').mockImplementationOnce(async (...args) => {
        const claim = await acquire(...args);
        expect(claim).not.toBeNull();
        await expect(service.inspect(id, actorId)).resolves.toEqual({ outcome: 'busy' });
        return claim;
      });
      try {
        await service.sweep();
        expect(spy).toHaveBeenNthCalledWith(1, intentId, { kind: 'RECOVERY', actorId: null });
        expect(spy).toHaveBeenNthCalledWith(2, intentId, { kind: 'OPERATOR', actorId });
      } finally {
        spy.mockRestore();
      }
      expect(await client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id } })).toMatchObject({
        fence: initial.fence + 1n,
        ownerToken: null,
        lastReconciledAt: expect.any(Date),
      });
      const logs = await client.auditLog.findMany({
        where: {
          resourceType: 'FulfillmentWorkflow',
          resourceId: id,
          action: 'fulfillment_reconcile',
        },
      });
      expect(logs).toHaveLength(2);
      for (const [userId, outcome] of [
        [actorId, 'busy'],
        [null, 'pending'],
      ] as const) {
        expect(logs.find((log) => log.userId === userId)).toMatchObject({
          createdAt: expect.any(Date),
          metadata: { outcome, state: 'AUTHORIZING' },
        });
      }
    });
  });
}, 180000);

it('[A12.resolved-noop] a resolved operator resume only adds an audit record', async () => {
  await withJournal(async (journal) => {
    const { client, intentId } = journal;
    const workflow = await client.fulfillmentWorkflow.create({
      data: { bookingIntentId: intentId, state: 'DEFINITIVE_FAILURE' },
    });
    const id = workflow.id;
    await withReconciliation(journal, async (service, actorId) => {
      await expect(service.inspect(id, actorId)).resolves.toEqual({ outcome: 'resolved' });
      expect(await client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id } })).toEqual(
        workflow,
      );
      expect(await client.providerOperation.count({ where: { workflowId: id } })).toBe(0);
      expect(await client.auditLog.findMany({ where: { resourceId: id } })).toMatchObject([
        {
          userId: actorId,
          resourceType: 'FulfillmentWorkflow',
          action: 'fulfillment_reconcile',
          createdAt: expect.any(Date),
          metadata: { outcome: 'resolved', state: 'DEFINITIVE_FAILURE' },
        },
      ]);
    });
  });
}, 180000);
