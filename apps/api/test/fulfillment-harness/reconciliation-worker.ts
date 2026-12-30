import { Test } from '@nestjs/testing';
import { AuditService } from '@/audit/audit.service';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { StripePaymentAdapter } from '@/common/stripe-payment.adapter';
import { StripeService } from '@/common/stripe.service';
import { BookingEventPublisherService } from '@/domain-events';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { PaymentMethodService } from '@/payment/payment-method.service';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { PaymentFulfillmentSaga } from '@/payment-fulfillment/payment-fulfillment.saga';
import { FULFILLMENT_GATEWAY_PORT, PAYMENT_GATEWAY_PORT } from '@/payment-fulfillment/ports';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { PrismaService } from '@/prisma/prisma.service';
import { FLIGHT_SEARCH_PORT } from '@/supplier/search/flight-search.port';
import { withJournal } from './journal-fixture';
import { startStripeServer } from './stripe-server';

type Journal = Parameters<Parameters<typeof withJournal>[0]>[0];
type Simulator = Awaited<ReturnType<typeof startStripeServer>>;
type Phase = 'capture' | 'sent' | 'release';

async function seed(journal: Journal, simulator: Simulator, phase: Phase) {
  const { client, claims, operations, intentId, newKey } = journal;
  const claim = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null });
  if (!claim) throw Error('Missing initial workflow lease');
  const id = claim.workflowId;
  const { paymentId } = await operations.reservePaymentAndIntentCreate(claim, {
    amount: 42000,
    currency: 'usd',
    attemptNumber: 1,
    stripeCustomerId: null,
    idempotencyKeyId: await newKey(),
  });
  const headers = { authorization: 'Bearer ' + simulator.applicationCredential };
  const url = simulator.origin + '/v1/payment_intents';
  const create = await fetch(url, {
    method: 'POST',
    headers,
    body: new URLSearchParams({
      amount: '42000',
      currency: 'usd',
      capture_method: 'manual',
      payment_method: 'pm_controlled',
      'metadata[bookingIntentId]': intentId,
      'metadata[paymentId]': paymentId,
    }),
  });
  expect(create.status).toBe(200);
  const { id: stripeId } = (await create.json()) as { id: string };
  const post = (action: string) =>
    fetch(url + '/' + stripeId + '/' + action, {
      method: 'POST',
      headers,
      body: new URLSearchParams(),
    });
  expect((await post('confirm')).status).toBe(200);
  await client.payment.update({
    where: { id: paymentId },
    data: { status: 'AUTHORIZED', stripePaymentIntentId: stripeId },
  });
  const { userId } = await client.bookingIntent.findUniqueOrThrow({ where: { id: intentId } });
  const booking = await client.booking.create({
    data: { bookingIntentId: intentId, userId, paymentId, totalAmount: 420, currency: 'usd' },
  });
  const releasing = phase === 'release';
  await client.fulfillmentWorkflow.update({
    where: { id },
    data: {
      // Legacy prepared captures may have neither the workflow booking link
      // nor a due time yet. The sweeper still has to recover their evidence.
      state: releasing ? 'COMPENSATING' : 'CAPTURE_UNCERTAIN',
      bookingId: releasing ? booking.id : null,
      currentCheckpoint: releasing ? 'supplier_rejected' : 'duffel_order_created',
    },
  });
  const order = await operations.getOrCreateOperation(claim, {
    provider: 'DUFFEL',
    purpose: 'ORDER_CREATE',
    logicalSequence: 1,
    paymentId,
  });
  const orderDispatch = await operations.prepareAttempt(claim, {
    operationId: order.id,
    kind: 'DISPATCH',
    requestFingerprint: 'sha256:order',
  });
  const supplierOrderId = 'ord_controlled';
  const previous = await operations.recordOutcome(claim, {
    attemptId: orderDispatch.id,
    outcome: releasing ? 'DEFINITIVE_FAILURE' : 'CONFIRMED',
    eventType: 'supplier_create_observed',
    providerObjectId: releasing ? null : supplierOrderId,
    amount: null,
    currency: null,
    observedAt: new Date(),
    safeEvidence: null,
  });
  expect(previous.kind).toBe('ADVANCED');
  if (!releasing) {
    // The journal observation and the saga's verified order snapshot are separate events.
    await client.paymentEvent.create({
      data: {
        paymentId,
        eventType: 'duffel_order_created',
        previousStatus: 'AUTHORIZED',
        newStatus: 'AUTHORIZED',
        amount: 42000,
        source: 'API',
        createdBy: userId,
        metadata: { id: supplierOrderId, bookingReference: 'TEST01' },
      },
    });
  }
  const { id: operationId } = await operations.getOrCreateOperation(claim, {
    provider: 'STRIPE',
    purpose: releasing ? 'AUTHORIZATION_RELEASE' : 'CAPTURE',
    logicalSequence: 1,
    paymentId,
  });
  const dispatch = await operations.prepareAttempt(claim, {
    operationId,
    kind: 'DISPATCH',
    requestFingerprint: 'sha256:dispatch',
  });
  const { startedAt: first } = await client.providerAttempt.findUniqueOrThrow({
    where: { id: dispatch.id },
  });
  if (phase === 'sent') {
    await simulator.selectFault(intentId, {
      provider: 'STRIPE',
      purpose: 'CAPTURE',
      bookingIntentId: intentId,
      outcome: 'CREATE_COMMITTED_LOST_RESPONSE',
    });
    await expect(post('capture')).rejects.toThrow();
    expect((await simulator.inspect(intentId)).captureRequests).toBe(1);
  }
  if (releasing) {
    await operations.recordOutcome(claim, {
      attemptId: dispatch.id,
      outcome: 'UNRESOLVED',
      eventType: 'release_unknown',
      providerObjectId: stripeId,
      amount: null,
      currency: null,
      observedAt: first,
      safeEvidence: null,
    });
  }
  const at = (milliseconds: number) => new Date(first.getTime() + milliseconds);
  const expiry = at(1800000);
  await client.paymentEvent.create({
    data: {
      paymentId,
      eventType: 'authorization_expiry',
      previousStatus: 'AUTHORIZED',
      newStatus: 'AUTHORIZED',
      provider: 'STRIPE',
      source: 'API',
      createdBy: 'controlled',
      metadata: { authorizationExpiresAt: expiry.toISOString() },
    },
  });
  expect(await claims.releaseClaim(claim)).toBe(true);
  return {
    client,
    id,
    operationId,
    paymentId,
    first,
    at,
    expiry,
    previous,
    bookingId: booking.id,
    ledger: () => simulator.inspect(intentId),
    workflow: () => client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id } }),
    attempts: () =>
      client.providerAttempt.findMany({ where: { operationId }, orderBy: { claimFence: 'asc' } }),
    release: async () => {
      expect((await post('cancel')).status).toBe(200);
    },
    retrievePaymentIntent: async (target: string) => {
      if (target !== stripeId) throw Error('Unexpected payment intent');
      const result = await fetch(url + '/' + target, { headers });
      if (!result.ok) throw Error('Controlled read failed');
      return result.json();
    },
  };
}

type Scenario = Awaited<ReturnType<typeof seed>>;
type Worker = Scenario & {
  service: FulfillmentReconciliationService;
  sweepAt: (ms: number) => Promise<void>;
};

export async function withWorker(
  phase: Phase,
  check: (worker: Worker) => Promise<void>,
  margin = 0,
) {
  await withJournal(async (journal) => {
    const simulator = await startStripeServer({ runId: journal.intentId });
    const key = 'FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS';
    const previous = process.env[key];
    process.env[key] = String(margin);
    try {
      const scenario = await seed(journal, simulator, phase);
      // Reopen the database and build a fresh worker. No claim or operation
      // service from the dispatch phase is reused by reconciliation.
      await journal.client.$disconnect();
      const module = await Test.createTestingModule({
        providers: [
          { provide: PrismaService, useValue: journal.client },
          FulfillmentWorkflowRepository,
          ProviderOperationService,
          AuditService,
          FulfillmentReconciliationService,
          PaymentFulfillmentSaga,
          BookingLifecycleService,
          {
            provide: StripeService,
            useValue: { retrievePaymentIntent: scenario.retrievePaymentIntent },
          },
          { provide: PAYMENT_GATEWAY_PORT, useClass: StripePaymentAdapter },
          { provide: FULFILLMENT_GATEWAY_PORT, useValue: {} },
          { provide: FLIGHT_SEARCH_PORT, useValue: {} },
          { provide: PaymentIdempotencyService, useValue: {} },
          { provide: PaymentMethodService, useValue: {} },
          {
            provide: BookingEventPublisherService,
            useValue: {
              createContext: (tx: unknown) => ({ tx, events: [] }),
              publish: async () => {},
            },
          },
        ],
      }).compile();
      try {
        const service = module.get(FulfillmentReconciliationService);
        const clock = jest.spyOn(service, 'now');
        await check({
          ...scenario,
          service,
          sweepAt: async (ms) => {
            clock.mockReturnValue(scenario.at(ms));
            await service.sweep();
          },
        });
      } finally {
        await module.close();
      }
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
      await simulator.close();
    }
  });
}
