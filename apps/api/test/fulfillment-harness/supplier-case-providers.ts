import type { Payment } from '@prisma/client';
import type {
  FulfillmentGatewayPort,
  PaymentGatewayPort,
  PortInvocationControl,
} from '@/payment-fulfillment/ports';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';

export const slices = [
  {
    segments: [
      {
        origin: { iata_code: 'SFO' },
        destination: { iata_code: 'LAX' },
        departing_at: '2029-04-01T12:00:00Z',
        arriving_at: '2029-04-01T13:30:00Z',
      },
    ],
  },
];
export const traveler = {
  id: 'pas_test',
  type: 'adult',
  given_name: 'Example',
  family_name: 'Fixture',
  born_on: '1990-01-01',
};
export const orderId = 'ord_controlled';
export const bookingReference = 'JRN001';

export function providers(payment: Payment, offerId: string, variant: string) {
  const {
    id: paymentId,
    bookingIntentId,
    amount,
    currency,
    stripePaymentIntentId: intentId,
  } = payment;
  const linkage = {
    observedBookingIntentId: bookingIntentId,
    observedPaymentId: paymentId,
    observedStripeCustomerId: null,
  };
  const orderLink = { ...linkage, observedOrderId: orderId, knownOrderMatched: true };
  const order = { orderId, bookingReference, slices, passengers: [traveler], linkage: orderLink };
  const candidate = {
    ...order,
    offerId,
    supplierAccountId: 'controlled',
    supplierEnvironment: 'test',
    observedTotalAmount: 397.25,
    observedCurrency: 'EUR',
  };
  const ledger: string[] = [];
  let expired = false;
  const stripe = {
    authorizeHold: jest.fn(),
    observePaymentIntent: jest.fn().mockImplementation(async () => ({
      intentId,
      amount,
      currency,
      linkage,
      observedAt: new Date(),
      outcome: expired ? 'DEFINITIVE_FAILURE' : 'CONFIRMED',
      rawStatus: expired ? 'canceled' : 'requires_capture',
      capturable: !expired,
      expiresAt: new Date(Date.now() + (variant === 'short-authorization' ? 5000 : 3600000)),
    })),
    voidHold: jest.fn().mockResolvedValue({ intentId, success: true, status: 'canceled' }),
    capturePayment: jest.fn().mockResolvedValue({
      intentId,
      success: true,
      status: 'succeeded',
      capturedAmount: amount,
      currency,
    }),
  } satisfies PaymentGatewayPort;

  function provenance(control: PortInvocationControl, source = 'AUTHORITATIVE_READ') {
    return {
      provider: 'DUFFEL',
      source,
      observedAt: new Date(),
      operationId: control.operationId,
      attemptId: control.attemptId,
      claimFence: control.claimFence,
    };
  }
  const supplier = {
    createOrder: jest.fn().mockImplementation(async () => {
      if (variant === 'supplier-rejected') throw new DefinitiveRejection('ORDER_CREATE');
      if (!['no-create-lost', 'zero', 'expired'].includes(variant)) ledger.push(orderId);
      if (variant === 'multiple') ledger.push('ord_another');
      if (variant !== 'confirmed') throw Error('Timed out awaiting order response');
      return {
        orderId,
        bookingReference,
        evidence: {
          id: orderId,
          bookingReference,
          slices,
          passengers: [{ id: traveler.id, type: traveler.type }],
        },
      };
    }),
    cancelOrder: jest.fn(),
    retrieveOrderSnapshot: jest.fn().mockResolvedValue({
      flightSnapshot: {
        segments: [
          { origin: 'SFO', destination: 'LAX', departureAt: slices[0].segments[0].departing_at },
        ],
      },
      passengerSnapshot: { passengers: [{ id: traveler.id, type: traveler.type }] },
    }),
    discoverCandidates: jest
      .fn()
      .mockImplementation(async (_criteria, control: PortInvocationControl) => ({
        matchStatus:
          ledger.length === 0
            ? 'NONE'
            : ledger.length > 1
              ? 'MULTIPLE_AMBIGUOUS'
              : 'SINGLE_MATCHED',
        matchedOrderId: ledger.length === 1 ? ledger[0] : undefined,
        candidates: ledger.map((id) => ({
          ...candidate,
          orderId: id,
          linkage: {
            ...orderLink,
            observedOrderId: id,
            observedPaymentId: variant === 'unlinked' ? 'another_payment' : paymentId,
          },
        })),
        outcome: 'UNRESOLVED',
        provenance: provenance(control, 'CANDIDATE_DISCOVERY'),
      })),
    observeOrder: jest.fn().mockImplementation(async (_id, control: PortInvocationControl) => ({
      ...order,
      confirmed: true,
      outcome: 'CONFIRMED',
      provenance: provenance(control),
    })),
    observeOrderPayment: jest
      .fn()
      .mockImplementation(async (_id, control: PortInvocationControl) => ({
        orderId,
        paymentId: 'bal_controlled',
        paidFromBalance: true,
        outcome: 'CONFIRMED',
        amount: 397.25,
        currency: 'EUR',
        provenance: provenance(control),
        linkage: {
          ...orderLink,
          observedPaymentId: 'bal_controlled',
          observedSupplierEnvironment: 'test',
        },
      })),
  } satisfies FulfillmentGatewayPort;
  return {
    stripe,
    supplier,
    ledger,
    expire: () => {
      expired = true;
    },
  };
}
