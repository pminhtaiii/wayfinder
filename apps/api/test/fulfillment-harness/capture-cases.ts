import { Test } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { AuditService } from '@/audit/audit.service';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { StripeService } from '@/common/stripe.service';
import { BookingEventPublisherService } from '@/domain-events';
import { EnrolledCancellationRefundService } from '@/payment/enrolled-cancellation-refund.service';
import { EnrolledConfirmation } from '@/payment-fulfillment/confirmation/enrolled';
import { reconcileRejection } from '@/payment-fulfillment/confirmation/reconcile-rejection';
import type { ConfirmationServices } from '@/payment-fulfillment/confirmation/types';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { PaymentFulfillmentSaga } from '@/payment-fulfillment/payment-fulfillment.saga';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import {
  FULFILLMENT_GATEWAY_PORT,
  PAYMENT_GATEWAY_PORT,
  type PortInvocationControl,
} from '@/payment-fulfillment/ports';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';
import { PrismaService } from '@/prisma/prisma.service';
import { RefundSettlementService } from '@/refund-settlement/refund-settlement.service';
import { withJournal } from './journal-fixture';

const intent = 'pi_controlled';
const order = 'ord_controlled';
const money = { amount: 42000, currency: 'usd' };
type Journal = Parameters<Parameters<typeof withJournal>[0]>[0];

async function authorizedOrder({ client, claims, operations, intentId, newKey }: Journal) {
  const acquired = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null });
  if (!acquired) throw Error('Missing fulfillment claim');
  const claim = acquired;
  const { paymentId, operation } = await operations.reservePaymentAndIntentCreate(claim, {
    ...money,
    idempotencyKeyId: await newKey(),
    attemptNumber: 1,
    stripeCustomerId: null,
  });
  async function confirm(operationId: string, providerObjectId: string, eventType: string) {
    const attempt = await operations.prepareAttempt(claim, {
      operationId,
      kind: 'DISPATCH',
      requestFingerprint: 'sha256:' + eventType,
    });
    const result = await operations.recordOutcome(claim, {
      attemptId: attempt.id,
      outcome: 'CONFIRMED',
      eventType,
      providerObjectId,
      ...money,
      observedAt: new Date(),
      safeEvidence: null,
    });
    expect(result.kind).toBe('ADVANCED');
  }
  await confirm(operation.id, intent, 'intent_created');
  const authorization = await operations.getOrCreateOperation(claim, {
    paymentId,
    logicalSequence: 1,
    purpose: 'AUTHORIZATION',
    provider: 'STRIPE',
  });
  await confirm(authorization.id, intent, 'authorization_observed');
  const payment = await client.payment.update({
    where: { id: paymentId },
    data: { status: 'AUTHORIZED' },
    include: { ancillarySelection: { include: { seatSelections: true, baggageSelections: true } } },
  });
  expect(payment.stripePaymentIntentId).toBe(intent);
  const { userId } = await client.bookingIntent.findUniqueOrThrow({ where: { id: intentId } });
  const { id: bookingId } = await client.booking.create({
    data: { userId, bookingIntentId: intentId, paymentId, totalAmount: 420, currency: 'USD' },
  });
  const supplier = await operations.getOrCreateOperation(claim, {
    paymentId,
    logicalSequence: 1,
    purpose: 'ORDER_CREATE',
    provider: 'DUFFEL',
  });
  await confirm(supplier.id, order, 'supplier_create_observed');
  await client.paymentEvent.create({
    data: {
      paymentId,
      eventType: 'duffel_order_created',
      source: 'API',
      createdBy: userId,
      previousStatus: 'AUTHORIZED',
      newStatus: 'AUTHORIZED',
      metadata: { id: order },
    },
  });
  const workflowId = claim.workflowId;
  await client.fulfillmentWorkflow.update({
    where: { id: workflowId },
    data: { bookingId, state: 'SUPPLIER_CONFIRMED' },
  });
  return {
    payment: { ...payment, stripePaymentIntentId: intent },
    bookingId,
    userId,
    workflowId,
    claim,
  };
}

async function fixture(journal: Journal) {
  const { client, operations, claims, intentId } = journal;
  const { payment, bookingId, workflowId, userId, claim } = await authorizedOrder(journal);
  const linkage = {
    observedPaymentId: payment.id,
    observedBookingIntentId: intentId,
    observedStripeCustomerId: null,
  };
  const gateway = {
    observePaymentIntent: jest.fn().mockResolvedValue({
      outcome: 'CONFIRMED',
      intentId: intent,
      rawStatus: 'requires_capture',
      capturable: true,
      expiresAt: new Date(Date.now() + 86400000),
      ...money,
      linkage,
    }),
    capturePayment: jest.fn(),
    observeCapture: jest.fn(),
    voidHold: jest.fn(),
    observeRelease: jest.fn(),
  };
  const supplier = { cancelOrder: jest.fn(), observeOrderCancellation: jest.fn() };
  const stripe = { createRefund: jest.fn().mockRejectedValue(Error('Response lost')) };
  // Stop at the handoff to the completion saga. A01 covers final booking confirmation.
  const saga = { confirmPayment: jest.fn() };
  const module = await Test.createTestingModule({
    providers: [
      AuditService,
      BookingLifecycleService,
      RefundSettlementService,
      EnrolledCancellationRefundService,
      FulfillmentReconciliationService,
      {
        provide: BookingEventPublisherService,
        useValue: {
          createContext: (tx: Prisma.TransactionClient) => ({ tx, events: [] }),
          publish: jest.fn(),
        },
      },
      { provide: PrismaService, useValue: client },
      { provide: FulfillmentWorkflowRepository, useValue: claims },
      { provide: ProviderOperationService, useValue: operations },
      { provide: PaymentFulfillmentSaga, useValue: saga },
      { provide: PAYMENT_GATEWAY_PORT, useValue: gateway },
      { provide: FULFILLMENT_GATEWAY_PORT, useValue: supplier },
      { provide: StripeService, useValue: stripe },
    ],
  }).compile();
  const services = {
    prisma: module.get(PrismaService),
    paymentGateway: module.get(PAYMENT_GATEWAY_PORT),
    fulfillmentGateway: module.get(FULFILLMENT_GATEWAY_PORT),
    auditService: module.get(AuditService),
    bookingLifecycleService: module.get(BookingLifecycleService),
  } as ConfirmationServices;
  const confirmation: EnrolledConfirmation = new EnrolledConfirmation(
    services,
    claims,
    operations,
    claim,
    {
      bookingId,
      payment,
      userId,
      ownership: {
        key: 'capture',
        userId,
        requestPath: '/confirm',
        requestHash: 'x',
        lockedAt: new Date(),
      },
      control: { beforeInvoke: () => confirmation.checkpoint() },
    },
  );
  const leg = (purpose: 'CAPTURE' | 'ORDER_CANCEL' | 'AUTHORIZATION_RELEASE' | 'REFUND') =>
    client.providerOperation.findFirstOrThrow({
      where: { workflowId, purpose },
      include: { attempts: { orderBy: { startedAt: 'asc' } } },
    });
  const workflow = () =>
    client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id: workflowId } });
  const compensate = () =>
    reconcileRejection({
      claim,
      payment,
      bookingId,
      services,
      workflows: claims,
      journal: operations,
      actorId: null,
    });
  return {
    ...journal,
    module,
    workflow,
    workflowId,
    gateway,
    supplier,
    saga,
    stripe,
    linkage,
    confirmation,
    compensate,
    leg,
    payment,
    bookingId,
    claim,
  };
}

function scenario(
  title: string,
  check: (data: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  it(
    title,
    async () => {
      await withJournal(async (journal) => {
        const data = await fixture(journal);
        const key = 'FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS';
        const previous = process.env[key];
        try {
          process.env[key] = '60000';
          await check(data);
        } finally {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
          await data.module.close();
        }
      });
    },
    180000,
  );
}

const captured = {
  success: true,
  status: 'succeeded',
  intentId: intent,
  capturedAmount: money.amount,
  currency: money.currency,
};

for (const mode of [
  'confirmed',
  'failed',
  'committed-lost',
  'uncommitted-lost',
  'processing',
] as const) {
  scenario(
    `[A05.${mode}] capture dispatch and durable recovery`,
    async ({
      gateway,
      confirmation,
      workflow,
      leg,
      supplier,
      claims,
      claim,
      module,
      workflowId,
      saga,
      linkage,
    }) => {
      const committed = mode === 'committed-lost';
      if (mode === 'confirmed') gateway.capturePayment.mockResolvedValue(captured);
      else if (mode === 'failed')
        gateway.capturePayment.mockRejectedValue(new DefinitiveRejection('CAPTURE'));
      else if (mode === 'processing')
        gateway.capturePayment.mockResolvedValue({ status: 'processing', success: false });
      else gateway.capturePayment.mockRejectedValue(Error('Lost capture response'));

      if (mode === 'confirmed') await confirmation.capture();
      else await expect(confirmation.capture()).rejects.toThrow('Awaiting provider reconciliation');
      const first = await leg('CAPTURE');
      expect(first.status).toBe(
        mode === 'confirmed'
          ? 'CONFIRMED'
          : mode === 'failed'
            ? 'DEFINITIVE_FAILURE'
            : 'UNRESOLVED',
      );
      expect(first.attempts).toMatchObject([{ kind: 'DISPATCH' }]);
      expect((await workflow()).state).toBe(
        mode === 'failed' ? 'COMPENSATING' : 'CAPTURE_UNCERTAIN',
      );
      expect(await claims.releaseClaim(claim)).toBe(true);
      if (first.status === 'UNRESOLVED') {
        gateway.observeCapture.mockImplementation(
          async (_id, _op, control: PortInvocationControl) => {
            await control.beforeInvoke();
            return {
              outcome: committed ? 'CONFIRMED' : 'NONFINAL',
              rawStatus: committed
                ? 'succeeded'
                : mode === 'processing'
                  ? 'processing'
                  : 'requires_capture',
              intentId: intent,
              succeeded: committed,
              capturedAmount: committed ? money.amount : 0,
              currency: money.currency,
              linkage,
              observedAt: new Date(),
            };
          },
        );
        await expect(
          module.get(FulfillmentReconciliationService).inspect(workflowId),
        ).resolves.toEqual({
          outcome: committed ? 'capture-verified' : 'pending',
        });
        expect(gateway.observeCapture).toHaveBeenCalledWith(intent, first.id, expect.anything());
        expect(await leg('CAPTURE')).toMatchObject({
          id: first.id,
          status: committed ? 'CONFIRMED' : 'UNRESOLVED',
          attempts: [{ kind: 'DISPATCH' }, { kind: 'RECONCILIATION' }],
        });
        expect(saga.confirmPayment).toHaveBeenCalledTimes(committed ? 1 : 0);
      }
      expect(gateway.capturePayment).toHaveBeenCalledTimes(1);
      expect(supplier.cancelOrder).not.toHaveBeenCalled();
      expect(gateway.voidHold).not.toHaveBeenCalled();
    },
  );
}

for (const mode of [
  'cancelled',
  'unknown',
  'rejected',
  'release-unknown',
  'late-release',
] as const) {
  const releaseLost = mode === 'release-unknown' || mode === 'late-release';
  scenario(
    `[${releaseLost ? 'A07' : 'A06'}.${mode}] compensate only verified effects`,
    async ({
      gateway,
      supplier,
      confirmation,
      compensate,
      leg,
      linkage,
      workflow,
      client,
      bookingId,
      payment,
      claim,
      claims,
    }) => {
      gateway.capturePayment.mockRejectedValue(new DefinitiveRejection('CAPTURE'));
      await expect(confirmation.capture()).rejects.toThrow('Awaiting provider reconciliation');
      expect((await leg('CAPTURE')).status).toBe('DEFINITIVE_FAILURE');
      supplier.cancelOrder.mockImplementation(async (_id, control: PortInvocationControl) => {
        await control.beforeInvoke();
        if (mode === 'rejected') throw new DefinitiveRejection('ORDER_CANCEL');
        if (mode === 'unknown') throw Error('Cancellation response lost');
        return { success: true, orderId: order, status: 'CANCELLED' };
      });
      let persistedBeforeRelease = false;
      gateway.voidHold.mockImplementation(async (_id, control: PortInvocationControl) => {
        await control.beforeInvoke();
        persistedBeforeRelease = (await leg('ORDER_CANCEL')).status === 'CONFIRMED';
        if (releaseLost) throw Error('Release response lost');
        return { success: true, intentId: intent, status: 'canceled' };
      });
      expect(await compensate()).toBe(mode === 'cancelled');
      const cancelled = mode === 'cancelled' || releaseLost;
      expect(persistedBeforeRelease).toBe(cancelled);
      expect((await leg('ORDER_CANCEL')).status).toBe(
        cancelled ? 'CONFIRMED' : mode === 'unknown' ? 'UNRESOLVED' : 'DEFINITIVE_FAILURE',
      );
      if (mode !== 'cancelled') {
        expect((await workflow()).state).toBe('COMPENSATING');
        expect((await client.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
          'AUTHORIZED',
        );
        if (releaseLost) {
          expect((await leg('AUTHORIZATION_RELEASE')).status).toBe('UNRESOLVED');
          gateway.observeRelease.mockImplementation(async (_id, control: PortInvocationControl) => {
            await control.beforeInvoke();
            return {
              outcome: mode === 'late-release' ? 'CONFIRMED' : 'UNRESOLVED',
              intentId: intent,
              voided: mode === 'late-release',
              linkage,
              provenance: control,
            };
          });
        } else supplier.observeOrderCancellation.mockResolvedValue({ outcome: 'UNRESOLVED' });
        expect(await compensate()).toBe(mode === 'late-release');
        if (releaseLost) {
          expect(await leg('AUTHORIZATION_RELEASE')).toMatchObject({
            status: mode === 'late-release' ? 'CONFIRMED' : 'UNRESOLVED',
            attempts: [{ kind: 'DISPATCH' }, { kind: 'RECONCILIATION' }],
          });
        } else
          expect(supplier.observeOrderCancellation).toHaveBeenCalledTimes(
            mode === 'unknown' ? 1 : 0,
          );
      }
      const resolved = mode === 'cancelled' || mode === 'late-release';
      expect(
        await client.auditLog.count({
          where: { resourceId: claim.workflowId, action: 'fulfillment_compensated' },
        }),
      ).toBe(resolved ? 1 : 0);
      expect((await workflow()).state).toBe(resolved ? 'DEFINITIVE_FAILURE' : 'COMPENSATING');
      expect((await client.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe(
        resolved ? 'FAILED' : 'PROCESSING',
      );
      expect((await client.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        resolved ? 'CANCELLED' : 'AUTHORIZED',
      );
      expect(supplier.cancelOrder).toHaveBeenCalledTimes(1);
      expect(gateway.voidHold).toHaveBeenCalledTimes(cancelled ? 1 : 0);
      expect(await claims.releaseClaim(claim)).toBe(true);
    },
  );
}

for (const mode of ['refund-unknown', 'late-refund'] as const) {
  scenario(
    `[A07.${mode}] a lost refund response cannot cause another refund`,
    async ({
      gateway,
      confirmation,
      leg,
      claims,
      claim,
      client,
      bookingId,
      payment,
      newKey,
      module,
      stripe,
    }) => {
      gateway.capturePayment.mockResolvedValue(captured);
      await confirmation.capture();
      expect(await leg('CAPTURE')).toMatchObject({ status: 'CONFIRMED', providerObjectId: intent });
      await confirmation.checkpoint('COMPLETED');
      expect(await claims.releaseClaim(claim)).toBe(true);
      const paymentId = payment.id;
      const paid = await client.payment.update({
        where: { id: paymentId },
        data: { status: 'SUCCEEDED' },
      });
      await client.booking.update({
        where: { id: bookingId },
        data: { status: 'CANCELLED_PENDING_REFUND' },
      });
      const obligation = await client.cancellationRefundObligation.create({
        data: {
          bookingId,
          paymentId,
          totalAmount: money.amount,
          airlineRefundAmount: money.amount,
          currency: money.currency,
        },
      });
      const refund = await client.refund.create({
        data: {
          paymentId,
          cancellationRefundObligationId: obligation.id,
          idempotencyKeyId: await newKey(),
          ...money,
          triggerType: 'USER',
        },
      });
      const service = module.get(EnrolledCancellationRefundService);
      expect(await service.dispatch(paid, refund, 'refund-original')).toBe(false);
      expect(await service.dispatch(paid, refund, 'refund-retry')).toBe(false);
      const first = await leg('REFUND');
      expect(first.status).toBe('UNRESOLVED');
      const where = { id: refund.id };
      expect(await client.refund.findUniqueOrThrow({ where })).toMatchObject({
        status: 'REFUND_PENDING',
        stripeRefundId: null,
      });
      const late = mode === 'late-refund';
      const event = {
        id: 'evt_controlled',
        type: 'charge.refunded',
        data: {
          object: {
            payment_intent: intent,
            currency: money.currency,
            refunds: {
              data: [
                {
                  ...money,
                  payment_intent: intent,
                  id: 're_controlled',
                  status: late ? 'succeeded' : 'pending',
                },
              ],
            },
          },
        },
      };
      expect(await service.handleEvent(paid, event)).toBe(true);
      expect(await service.handleEvent(paid, event)).toBe(true);
      expect(stripe.createRefund).toHaveBeenCalledTimes(1);
      expect(await leg('REFUND')).toMatchObject({
        id: first.id,
        status: late ? 'CONFIRMED' : 'UNRESOLVED',
        attempts: late
          ? [{ kind: 'DISPATCH' }, { kind: 'RECONCILIATION' }]
          : [{ kind: 'DISPATCH' }],
      });
      expect(await client.refund.findUniqueOrThrow({ where })).toMatchObject({
        status: late ? 'SUCCEEDED' : 'REFUND_PENDING',
        stripeRefundId: late ? 're_controlled' : null,
      });
      expect((await client.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe(
        late ? 'CANCELLED_AND_REFUNDED' : 'CANCELLED_PENDING_REFUND',
      );
      const entries = await client.ledgerEntry.findMany({
        where: { refundTransactionId: refund.id },
      });
      expect(entries.map((entry) => entry.entryType).sort()).toEqual(
        late ? ['CREDIT', 'DEBIT'] : [],
      );
      for (const entry of entries) expect(entry).toMatchObject(money);
    },
  );
}
