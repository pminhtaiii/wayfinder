import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/audit/audit.service';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { BookingEventPublisherService } from '@/domain-events';
import { PaymentMethodService } from '@/payment/payment-method.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { PaymentFulfillmentSaga } from '@/payment-fulfillment/payment-fulfillment.saga';
import { EnrolledConfirmation } from '@/payment-fulfillment/confirmation/enrolled';
import { createSupplierOrder } from '@/payment-fulfillment/confirmation/supplier';
import { completeCaptured } from '@/payment-fulfillment/confirmation/completion';
import { reconcileRejection } from '@/payment-fulfillment/confirmation/reconcile-rejection';
import type {
  BookingConfirmation,
  ConfirmationServices,
} from '@/payment-fulfillment/confirmation/types';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { PAYMENT_GATEWAY_PORT, FULFILLMENT_GATEWAY_PORT } from '@/payment-fulfillment/ports';
import { withJournal } from './journal-fixture';
import { providers, traveler, slices, orderId, bookingReference } from './supplier-case-providers';

type Journal = Parameters<Parameters<typeof withJournal>[0]>[0];

async function setup({ claims, operations, client, intentId, newKey }: Journal) {
  const intent = await client.bookingIntent.findUniqueOrThrow({ where: { id: intentId } });
  await client.bookingIntent.update({
    where: { id: intentId },
    data: {
      rawOfferSnapshot: { id: intent.supplierOfferId, slices },
      passengers: {
        create: {
          position: 1,
          type: 'ADULT',
          givenName: traveler.given_name,
          familyName: traveler.family_name,
          supplierPassengerId: traveler.id,
          dateOfBirth: new Date(traveler.born_on),
          gender: 'M',
        },
      },
    },
  });
  const claim = await claims.acquireClaim(intentId, { kind: 'SAGA', actorId: null });
  if (!claim) throw Error('Expected initial claim');
  const key = await newKey();
  const { paymentId, operation } = await operations.reservePaymentAndIntentCreate(claim, {
    idempotencyKeyId: key,
    amount: 42000,
    currency: 'usd',
    attemptNumber: 1,
    stripeCustomerId: null,
  });
  const attempt = await operations.prepareAttempt(claim, {
    operationId: operation.id,
    kind: 'DISPATCH',
    requestFingerprint: 'sha256:create',
  });
  const stripePaymentIntentId = 'pi_controlled';
  await operations.recordOutcome(claim, {
    attemptId: attempt.id,
    outcome: 'CONFIRMED',
    eventType: 'intent_created',
    providerObjectId: stripePaymentIntentId,
    observedAt: new Date(),
    amount: 42000,
    currency: 'usd',
    safeEvidence: null,
  });
  const authorization = await operations.getOrCreateOperation(claim, {
    paymentId,
    provider: 'STRIPE',
    purpose: 'AUTHORIZATION',
    logicalSequence: 1,
  });
  await operations.prepareAttempt(claim, {
    operationId: authorization.id,
    kind: 'DISPATCH',
    requestFingerprint: 'sha256:authorize',
  });
  const payment = await client.payment.update({
    where: { id: paymentId },
    data: { status: 'AUTHORIZED' },
    include: { ancillarySelection: { include: { seatSelections: true, baggageSelections: true } } },
  });
  expect(payment.stripePaymentIntentId).toBe(stripePaymentIntentId);
  const { userId } = intent;
  const booking = await client.booking.create({
    data: { userId, bookingIntentId: intentId, paymentId, totalAmount: 420, currency: 'USD' },
  });
  const request: BookingConfirmation = {
    userId,
    bookingId: booking.id,
    payment: { ...payment, stripePaymentIntentId },
    ownership: {
      key,
      userId,
      requestPath: '/api/bookings/payment/confirm',
      requestHash: 'a'.repeat(64),
      lockedAt: new Date(),
    },
    control: {
      beforeInvoke: async () => {
        await request.enrolled?.checkpoint();
      },
    },
  };
  return { claim, request, offerId: intent.supplierOfferId };
}

async function exercise(journal: Journal, variant: string) {
  const { claims, operations, client } = journal;
  const { claim, request, offerId } = await setup(journal);
  const { payment, bookingId } = request;
  const { stripe, supplier, ledger, expire } = providers(payment, offerId, variant);
  const module = await Test.createTestingModule({
    providers: [
      BookingLifecycleService,
      AuditService,
      FulfillmentReconciliationService,
      { provide: PrismaService, useValue: client },
      { provide: BookingEventPublisherService, useValue: {} },
      { provide: PaymentMethodService, useValue: {} },
      {
        provide: PaymentIdempotencyService,
        useValue: {
          advanceSagaCheckpoint: jest.fn(),
          assertOwned: jest.fn(),
          completeSagaKeyAtomic: jest.fn(),
        },
      },
      { provide: FulfillmentWorkflowRepository, useValue: claims },
      { provide: ProviderOperationService, useValue: operations },
      { provide: PaymentFulfillmentSaga, useValue: {} },
      { provide: PAYMENT_GATEWAY_PORT, useValue: stripe },
      { provide: FULFILLMENT_GATEWAY_PORT, useValue: supplier },
    ],
  }).compile();
  try {
    const services: ConfirmationServices = {
      prisma: module.get(PrismaService),
      bookingLifecycleService: module.get(BookingLifecycleService),
      auditService: module.get(AuditService),
      idempotency: module.get(PaymentIdempotencyService),
      logger: new Logger('controlled'),
      paymentGateway: stripe,
      fulfillmentGateway: supplier,
    };
    const enrolled = new EnrolledConfirmation(services, claims, operations, claim, request);
    request.enrolled = enrolled;
    const workflow = () =>
      client.fulfillmentWorkflow.findUniqueOrThrow({ where: { id: claim.workflowId } });
    const booking = () => client.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const legs = () =>
      client.providerOperation.findMany({
        where: {
          paymentId: payment.id,
          purpose: { in: ['ORDER_CREATE', 'CAPTURE', 'AUTHORIZATION_RELEASE'] },
        },
        include: { attempts: { where: { kind: 'DISPATCH' } } },
      });
    const create = () => createSupplierOrder(services, request);
    if (variant === 'short-authorization') {
      await expect(create()).rejects.toThrow('Authorization requires review');
      expect(supplier.createOrder).not.toHaveBeenCalled();
      expect(await legs()).toHaveLength(0);
      expect(
        await client.paymentEvent.count({
          where: { paymentId: payment.id, eventType: 'authorization_expiry' },
        }),
      ).toBe(1);
      expect(await claims.releaseClaim(claim)).toBe(true);
      return;
    }
    if (variant === 'confirmed') {
      await create();
      expect(await workflow()).toMatchObject({ state: 'SUPPLIER_CONFIRMED' });
      expect(supplier.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          offerId,
          metadata: { bookingIntentId: journal.intentId, paymentId: payment.id },
          passengers: [expect.objectContaining({ duffelPassengerId: traveler.id })],
        }),
        expect.anything(),
      );
      expect(stripe.capturePayment).not.toHaveBeenCalled();
      await enrolled.capture();
      await expect(
        completeCaptured(services, request, module.get(PaymentMethodService)),
      ).resolves.toMatchObject({ success: true, bookingReference });
      expect(await booking()).toMatchObject({
        status: 'CONFIRMED',
        supplierOrderId: orderId,
        pnrReference: bookingReference,
        passengerSnapshot: { passengers: [{ id: traveler.id }] },
      });
      expect(await workflow()).toMatchObject({ state: 'COMPLETED' });
      expect(await client.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
        status: 'SUCCEEDED',
        amount: 42000,
      });
      expect(stripe.capturePayment).toHaveBeenCalledTimes(1);
      expect(ledger).toEqual([orderId]);
      expect(await claims.releaseClaim(claim)).toBe(true);
      return;
    }
    await expect(create()).rejects.toThrow('Awaiting provider reconciliation');
    if (variant === 'supplier-rejected') {
      expect(ledger).toHaveLength(0);
      expect(await workflow()).toMatchObject({ state: 'COMPENSATING' });
      expect(
        await reconcileRejection({
          payment,
          claim,
          bookingId,
          actorId: null,
          services,
          workflows: claims,
          journal: operations,
        }),
      ).toBe(true);
      expect(await booking()).toMatchObject({ status: 'FAILED', supplierOrderId: null });
      expect(await workflow()).toMatchObject({
        state: 'DEFINITIVE_FAILURE',
        currentCheckpoint: 'authorization_released',
      });
      expect(await legs()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ purpose: 'ORDER_CREATE', status: 'DEFINITIVE_FAILURE' }),
          expect.objectContaining({ purpose: 'AUTHORIZATION_RELEASE', status: 'CONFIRMED' }),
        ]),
      );
      expect(stripe.capturePayment).not.toHaveBeenCalled();
      expect(stripe.voidHold).toHaveBeenCalledTimes(1);
      expect(await claims.releaseClaim(claim)).toBe(true);
      return;
    }
    expect(await workflow()).toMatchObject({
      state: 'SUPPLIER_UNCERTAIN',
      firstUncertainAt: expect.any(Date),
    });
    expect(await legs()).toMatchObject([
      { purpose: 'ORDER_CREATE', status: 'UNRESOLVED', attempts: [{ status: 'UNRESOLVED' }] },
    ]);
    const linked = ['linked', 'created-lost', 'late-order'].includes(variant);
    if (variant === 'expired' || variant === 'late-order') expire();
    expect(ledger.length).toBe(
      ['zero', 'no-create-lost', 'expired'].includes(variant) ? 0 : variant === 'multiple' ? 2 : 1,
    );
    expect(await claims.releaseClaim(claim)).toBe(true);
    await expect(
      module.get(FulfillmentReconciliationService).inspect(claim.workflowId),
    ).resolves.toEqual({ outcome: linked ? 'order-verified' : 'pending' });
    expect(supplier.discoverCandidates).toHaveBeenCalledTimes(1);
    expect(supplier.observeOrderPayment).toHaveBeenCalledTimes(linked ? 1 : 0);
    expect(await legs()).toMatchObject([
      {
        purpose: 'ORDER_CREATE',
        status: linked ? 'CONFIRMED' : 'UNRESOLVED',
        providerObjectId: linked ? orderId : null,
        attempts: [{ kind: 'DISPATCH' }],
      },
    ]);
    expect(await workflow()).toMatchObject({
      state: linked ? 'SUPPLIER_CONFIRMED' : 'SUPPLIER_UNCERTAIN',
    });
    expect(
      await client.paymentEvent.count({
        where: { paymentId: payment.id, eventType: 'duffel_order_created' },
      }),
    ).toBe(linked ? 1 : 0);
    if (variant === 'expired' || variant === 'late-order') {
      const next = await claims.acquireClaim(journal.intentId, { kind: 'RECOVERY', actorId: null });
      if (!next) throw Error('Expected recovery lease');
      const recovery = new EnrolledConfirmation(services, claims, operations, next, request);
      await expect(linked ? recovery.capture() : recovery.requireAuthorization()).rejects.toThrow(
        'Authorization requires review',
      );
      expect(await workflow()).toMatchObject({
        state: linked ? 'COMPENSATING' : 'SUPPLIER_UNCERTAIN',
      });
      expect(await claims.releaseClaim(next)).toBe(true);
    }
    expect(supplier.createOrder).toHaveBeenCalledTimes(1);
    expect(stripe.capturePayment).not.toHaveBeenCalled();
    expect(stripe.voidHold).not.toHaveBeenCalled();
    expect(supplier.cancelOrder).not.toHaveBeenCalled();
  } finally {
    await module.close();
  }
}

describe('Supplier order evidence', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS: '60000',
      DUFFEL_ENVIRONMENT: 'test',
      DUFFEL_ACCOUNT_ID: 'controlled',
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  for (const name of [
    'A01.confirmed',
    'A02.supplier-rejected',
    'A03.no-create-lost',
    'A03.created-lost',
    'A04.zero',
    'A04.linked',
    'A04.multiple',
    'A04.unlinked',
    'A08.short-authorization',
    'A08.expired',
    'A08.late-order',
  ]) {
    it(
      '[' + name + '] persist supplier evidence before advancing payment',
      async () => {
        await withJournal((journal) => exercise(journal, name.split('.')[1]));
      },
      180000,
    );
  }
});
