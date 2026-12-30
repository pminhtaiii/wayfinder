import { reconcileRejection } from './reconcile-rejection';
import { DefinitiveRejection } from '../ports/definitive-rejection';

function setup(orderRejected = false) {
  const legs = [
    {
      purpose: 'ORDER_CREATE',
      status: orderRejected ? 'DEFINITIVE_FAILURE' : 'CONFIRMED',
      providerObjectId: orderRejected ? null : 'ord',
    },
    ...(orderRejected ? [] : [{ purpose: 'CAPTURE', status: 'DEFINITIVE_FAILURE' }]),
  ];
  const payment = {
    id: 'payment',
    bookingIntentId: 'intent',
    stripePaymentIntentId: 'pi',
    stripeCustomerId: 'cus',
    status: 'AUTHORIZED',
    fulfillmentWorkflowId: 'workflow',
    amount: 1000,
    currency: 'USD',
    attemptNumber: 1,
  };
  const cancelOrder = jest
    .fn()
    .mockResolvedValue({ orderId: 'ord', success: true, status: 'CANCELLED' });
  const voidHold = jest
    .fn()
    .mockResolvedValue({ intentId: 'pi', success: true, status: 'canceled' });
  const observePaymentIntent = jest.fn().mockResolvedValue({
    intentId: 'pi',
    amount: 1000,
    currency: 'USD',
    outcome: 'CONFIRMED',
    rawStatus: 'requires_capture',
    linkage: {
      observedPaymentId: 'payment',
      observedBookingIntentId: 'intent',
      observedStripeCustomerId: 'cus',
    },
    capturable: true,
    expiresAt: new Date(Date.now() + 600000),
  });
  const findUniqueOrThrow = jest
    .fn()
    .mockResolvedValue({ paymentId: 'payment', status: 'NOT_STARTED' });
  const recordOutcome = jest.fn().mockResolvedValue({ kind: 'ADVANCED' });
  const update = jest.fn();
  const tx = {
    fulfillmentWorkflow: { update },
    payment: { update },
    paymentEvent: { create: jest.fn() },
    bookingIntent: { update },
  };
  const input = {
    payment,
    claim: { workflowId: 'workflow', fence: 1n },
    actorId: 'admin',
    bookingId: 'booking',
    services: {
      prisma: {
        providerOperation: { findMany: jest.fn().mockResolvedValue(legs), findUniqueOrThrow },
      },
      paymentGateway: { observePaymentIntent, voidHold },
      fulfillmentGateway: { cancelOrder },
      bookingLifecycleService: { updateToFailed: jest.fn() },
      auditService: { createLog: jest.fn() },
    },
    workflows: {
      runFencedTransaction: async (_: unknown, write: (db: unknown) => Promise<void>) => {
        await write(tx);
        return { kind: 'APPLIED' };
      },
    },
    journal: {
      getOrCreateOperation: jest.fn().mockResolvedValue({ id: 'op' }),
      prepareAttempt: jest.fn().mockResolvedValue({ id: 'attempt' }),
      recordOutcome,
    },
  };
  return {
    run: () => reconcileRejection(input as never),
    cancelOrder,
    voidHold,
    observePaymentIntent,
    findUniqueOrThrow,
    recordOutcome,
    update,
  };
}

it('releases a linked hold on a definite order rejection without attempting cancellation', async () => {
  const test = setup(true);
  expect(await test.run()).toBe(true);
  expect(test.cancelOrder).not.toHaveBeenCalled();
  expect(test.voidHold).toHaveBeenCalledTimes(1);
  expect(test.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: { status: 'CANCELLED' } }),
  );
});

it('a capture refusal requires a fresh linked hold and durable cancellation before release', async () => {
  const test = setup();
  expect(await test.run()).toBe(true);
  expect(test.observePaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(
    test.cancelOrder.mock.invocationCallOrder[0],
  );
  expect(test.recordOutcome.mock.invocationCallOrder[0]).toBeLessThan(
    test.voidHold.mock.invocationCallOrder[0],
  );
});

it.each([
  [new Error('timeout'), 'UNRESOLVED'],
  [new DefinitiveRejection('ORDER_CANCEL'), 'DEFINITIVE_FAILURE'],
] as const)('does not release on a cancellation error %s', async (error, outcome) => {
  const test = setup();
  test.cancelOrder.mockRejectedValue(error);
  expect(await test.run()).toBe(false);
  expect(test.recordOutcome).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ outcome }),
  );
  expect(test.voidHold).not.toHaveBeenCalled();
  expect(test.update).not.toHaveBeenCalled();
});

it('never repeats an uncertain release or treats it as a success', async () => {
  const test = setup(true);
  test.findUniqueOrThrow.mockResolvedValue({ paymentId: 'payment', status: 'UNRESOLVED' });
  expect(await test.run()).toBe(false);
  expect(test.voidHold).not.toHaveBeenCalled();
  expect(test.update).not.toHaveBeenCalled();
});

it('stops when ownership is lost before cancellation evidence can advance the workflow', async () => {
  const test = setup();
  test.recordOutcome.mockResolvedValue({ kind: 'EVIDENCE_ONLY' });
  expect(await test.run()).toBe(false);
  expect(test.voidHold).not.toHaveBeenCalled();
  expect(test.update).not.toHaveBeenCalled();
});
