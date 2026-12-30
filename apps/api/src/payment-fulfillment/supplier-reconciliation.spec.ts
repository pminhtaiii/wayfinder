import { Test } from '@nestjs/testing';
import type { Payment } from '@prisma/client';
import type { PrismaService } from '@/prisma/prisma.service';
import type { FulfillmentGatewayPort } from './ports';
import { readLinkedOrder } from './supplier-reconciliation';

const now = new Date();
const payment: Payment = {
  id: 'payment',
  bookingIntentId: 'intent',
  fulfillmentWorkflowId: 'workflow',
  ancillarySelectionId: null,
  ancillarySelectionVersion: null,
  attemptNumber: 1,
  idempotencyKeyId: 'request',
  stripePaymentIntentId: 'pi',
  stripeCustomerId: null,
  amount: 25000,
  currency: 'usd',
  paymentMethodType: null,
  status: 'CREATED',
  preDisputeStatus: null,
  version: 0,
  createdAt: now,
  updatedAt: now,
};
const control = {
  beforeInvoke: jest.fn(),
  operationId: 'op',
  attemptId: 'attempt',
  claimFence: 4n,
};
const slices = [
  {
    segments: [
      {
        origin: { iata_code: 'SFO' },
        destination: { iata_code: 'JFK' },
        departing_at: '2028-04-15T12:00:00',
        arriving_at: '2028-04-15T20:00:00',
      },
    ],
  },
];
const traveler = {
  id: 'pas',
  type: 'adult',
  given_name: 'Test',
  family_name: 'Traveler',
  born_on: '1990-01-01',
};
const intent = {
  supplierOfferId: 'offer',
  rawOfferSnapshot: { id: 'offer', slices },
  passengers: [
    {
      supplierPassengerId: 'pas',
      type: 'ADULT',
      givenName: 'Test',
      familyName: 'Traveler',
      dateOfBirth: new Date('1990-01-01'),
    },
  ],
};
const provenance = {
  provider: 'DUFFEL',
  source: 'AUTHORITATIVE_READ',
  operationId: 'op',
  attemptId: 'attempt',
  claimFence: 4n,
  observedAt: now,
};
const linkage = {
  observedOrderId: 'ord',
  observedBookingIntentId: 'intent',
  observedPaymentId: 'payment',
  knownOrderMatched: true,
};
const candidate = {
  orderId: 'ord',
  bookingReference: 'TEST',
  supplierEnvironment: 'test',
  supplierAccountId: 'account',
  observedTotalAmount: 137.25,
  observedCurrency: 'EUR',
  offerId: 'offer',
  slices,
  passengers: [traveler],
  linkage: {
    ...linkage,
    bookingIntentMatched: true,
    supplierAccountMatched: true,
    supplierEnvironmentMatched: true,
  },
};
const discovery = {
  matchStatus: 'SINGLE_MATCHED',
  matchedOrderId: 'ord',
  candidates: [candidate],
  outcome: 'UNRESOLVED',
  provenance: { ...provenance, source: 'CANDIDATE_DISCOVERY' },
};
const order = {
  orderId: 'ord',
  bookingReference: 'TEST',
  confirmed: true,
  outcome: 'CONFIRMED',
  linkage,
  provenance,
  slices,
  passengers: [{ id: 'pas', type: 'adult', given_name: 'REDACTED' }],
};
const balance = {
  orderId: 'ord',
  paymentId: 'balance',
  paidFromBalance: true,
  outcome: 'CONFIRMED',
  amount: 137.25,
  currency: 'EUR',
  provenance,
  linkage: {
    observedOrderId: 'ord',
    knownOrderMatched: true,
    observedPaymentId: 'balance',
    observedSupplierEnvironment: 'test',
  },
};

async function fixture() {
  const journal = {
    linkedOrderId: null,
    providerObjectId: null,
    workflow: { bookingIntent: intent },
  };
  const findFirst = jest.fn().mockResolvedValue(journal);
  const moduleRef = await Test.createTestingModule({
    providers: [{ provide: 'store', useValue: { providerOperation: { findFirst } } }],
  }).compile();
  const db = moduleRef.get<PrismaService>('store');
  const gateway = {
    createOrder: jest.fn(),
    cancelOrder: jest.fn(),
    retrieveOrderSnapshot: jest.fn(),
    discoverCandidates: jest.fn().mockResolvedValue(discovery),
    observeOrder: jest.fn().mockResolvedValue(order),
    observeOrderPayment: jest.fn().mockResolvedValue(balance),
  } satisfies FulfillmentGatewayPort;
  return {
    gateway,
    journal,
    findFirst,
    read: () => readLinkedOrder(gateway, db, payment, control),
  };
}

describe('linked supplier order recovery', () => {
  const original = process.env;
  beforeEach(() => {
    process.env = { ...original, DUFFEL_ENVIRONMENT: 'test', DUFFEL_ACCOUNT_ID: 'account' };
  });
  afterEach(() => {
    process.env = original;
  });

  it('uses the supplier balance independently of the traveler amount and returns only safe evidence', async () => {
    const { gateway, read, findFirst } = await fixture();
    const recovery = await read();
    expect(recovery).toMatchObject({
      id: 'ord',
      bookingReference: 'TEST',
      passengers: [{ id: 'pas', type: 'adult' }],
    });
    expect(JSON.stringify(recovery)).not.toContain('Traveler');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'op',
          workflowId: 'workflow',
          paymentId: 'payment',
          purpose: 'ORDER_CREATE',
          provider: 'DUFFEL',
        }),
      }),
    );
    expect(gateway.discoverCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        offerId: 'offer',
        supplierAccountId: 'account',
        supplierEnvironment: 'test',
        paymentId: 'payment',
        expectedPassengers: [expect.objectContaining({ passengerId: 'pas', type: 'adult' })],
        expectedSlices: [
          { segments: [expect.objectContaining({ originIata: 'SFO', destinationIata: 'JFK' })] },
        ],
      }),
      control,
    );
    expect(gateway.observeOrder).toHaveBeenCalledWith('ord', control);
    expect(gateway.observeOrderPayment).toHaveBeenCalledWith('ord', control);
    expect(gateway.retrieveOrderSnapshot).not.toHaveBeenCalled();
    expect(gateway.createOrder).not.toHaveBeenCalled();
    expect(gateway.cancelOrder).not.toHaveBeenCalled();
  });

  it('does not query the supplier without the original operation or an itinerary', async () => {
    const { gateway, findFirst, read } = await fixture();
    findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        workflow: { bookingIntent: { ...intent, rawOfferSnapshot: { id: 'offer' } } },
      });
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    delete process.env.DUFFEL_ACCOUNT_ID;
    await expect(read()).resolves.toBeNull();
    expect(gateway.discoverCandidates).not.toHaveBeenCalled();
  });

  it('refuses conflicting durable evidence, ambiguous matches and unlinked travelers', async () => {
    const { gateway, findFirst, read, journal } = await fixture();
    findFirst.mockResolvedValueOnce({ ...journal, linkedOrderId: 'another' });
    await expect(read()).resolves.toBeNull();
    for (const bad of [
      { matchStatus: 'MULTIPLE_AMBIGUOUS' },
      { matchedOrderId: null },
      { candidates: [candidate, candidate] },
      { candidates: [{ ...candidate, supplierAccountId: 'another' }] },
      { candidates: [{ ...candidate, passengers: [{ ...traveler, family_name: 'Different' }] }] },
    ]) {
      gateway.discoverCandidates.mockResolvedValueOnce({ ...discovery, ...bad });
      await expect(read()).resolves.toBeNull();
    }
    expect(gateway.observeOrder).not.toHaveBeenCalled();
  });

  it('rejects stale, contradictory, missing or unpaid observations', async () => {
    const { gateway, read } = await fixture();
    for (const bad of [
      { confirmed: false },
      { orderId: 'other' },
      { slices: [] },
      { passengers: [{ id: 'another' }] },
      { linkage: { ...linkage, observedPaymentId: 'other' } },
      { provenance: { ...provenance, claimFence: 3n } },
    ]) {
      gateway.observeOrder.mockResolvedValueOnce({ ...order, ...bad });
      await expect(read()).resolves.toBeNull();
    }
    expect(gateway.observeOrderPayment).not.toHaveBeenCalled();
    for (const bad of [
      { amount: 250 },
      { currency: 'USD' },
      { paidFromBalance: false },
      { outcome: 'NONFINAL' },
      { orderId: 'another' },
      { provenance: { ...provenance, source: 'WEBHOOK' } },
    ]) {
      gateway.observeOrderPayment.mockResolvedValueOnce({ ...balance, ...bad });
      await expect(read()).resolves.toBeNull();
    }
    gateway.observeOrderPayment.mockRejectedValueOnce(new Error('unavailable'));
    await expect(read()).resolves.toBeNull();
  });
});
