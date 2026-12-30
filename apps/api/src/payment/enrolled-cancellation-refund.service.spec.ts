import { EnrolledCancellationRefundService } from './enrolled-cancellation-refund.service';

const payment = {
  id: 'payment',
  attemptNumber: 1,
  bookingIntentId: 'intent',
  stripePaymentIntentId: 'pi_1',
  fulfillmentWorkflowId: 'workflow',
  amount: 10000,
  currency: 'usd',
};
const refund = {
  id: 'refund',
  paymentId: 'payment',
  amount: 3200,
  currency: 'USD',
  cancellationRefundObligationId: 'obligation',
  status: 'REFUND_PENDING',
};
const succeeded = {
  id: 're_1',
  payment_intent: 'pi_1',
  amount: 3200,
  currency: 'usd',
  status: 'succeeded',
};
const event = (data: unknown[]) => ({
  id: 'evt_1',
  type: 'charge.refunded',
  data: { object: { payment_intent: 'pi_1', currency: 'usd', refunds: { data } } },
});
function setup() {
  const op = {
    id: 'operation',
    status: 'NOT_STARTED',
    attempts: [] as { requestFingerprint: string }[],
  };
  const createRefund = jest.fn().mockResolvedValue(succeeded);
  const settleVerifiedOutcome = jest.fn().mockResolvedValue({ transactionStatus: 'SUCCEEDED' });
  const prepareAttempt = jest.fn().mockImplementation((_claim, attempt) => {
    if (attempt.kind === 'DISPATCH') op.attempts.push(attempt);
    return { id: 'attempt' };
  });
  const recordOutcome = jest.fn().mockImplementation((_claim, input) => {
    op.status = input.outcome;
    return { kind: 'ADVANCED' };
  });
  const releaseClaim = jest.fn();
  const service = new EnrolledCancellationRefundService(
    {
      providerOperation: {
        findFirst: jest.fn().mockResolvedValue(op),
        findUniqueOrThrow: jest.fn().mockResolvedValue(op),
      },
      refund: { findMany: jest.fn().mockResolvedValue([refund]) },
    } as never,
    { createRefund } as never,
    {
      acquireClaim: jest.fn().mockResolvedValue({ workflowId: 'workflow' }),
      releaseClaim,
    } as never,
    {
      getOrCreateOperation: jest.fn().mockResolvedValue(op),
      prepareAttempt,
      recordOutcome,
    } as never,
    { settleVerifiedOutcome } as never,
  );
  return {
    dispatch: () => service.dispatch(payment as never, refund as never, 'key'),
    deliver: (items: unknown[]) => service.handleEvent(payment as never, event(items)),
    createRefund,
    recordOutcome,
    settleVerifiedOutcome,
    releaseClaim,
    prepareAttempt,
  };
}

it('settles once for a confirmed refund bound to the captured intent and exact amount', async () => {
  const test = setup();
  expect(await test.dispatch()).toBe(true);
  expect(test.createRefund).toHaveBeenCalledWith(
    'pi_1',
    3200,
    'requested_by_customer',
    'key',
    false,
  );
  expect(test.settleVerifiedOutcome).toHaveBeenCalledTimes(1);
  expect(test.releaseClaim).toHaveBeenCalledTimes(1);
});

it.each([
  { status: 'pending' },
  { amount: 10 },
  { currency: 'eur' },
  { payment_intent: 'pi_other' },
])('never treats an id or incompatible response as settlement %o', async (change) => {
  const test = setup();
  test.createRefund.mockResolvedValue({ ...succeeded, ...change });
  expect(await test.dispatch()).toBe(false);
  expect(await test.dispatch()).toBe(false);
  expect(test.createRefund).toHaveBeenCalledTimes(1);
  expect(test.recordOutcome).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ outcome: 'UNRESOLVED' }),
  );
  expect(test.settleVerifiedOutcome).not.toHaveBeenCalled();
});

it('reconciles a lost response only on a unique matching verified refund without a second dispatch', async () => {
  const test = setup();
  test.createRefund.mockRejectedValue(new Error('response unavailable'));
  expect(await test.dispatch()).toBe(false);
  await test.deliver([{ ...succeeded, amount: 10 }]);
  await test.deliver([succeeded, { ...succeeded, id: 're_2' }]);
  await test.deliver([{ ...succeeded, status: 'pending' }]);
  expect(test.settleVerifiedOutcome).not.toHaveBeenCalled();
  await test.deliver([succeeded]);
  expect(test.createRefund).toHaveBeenCalledTimes(1);
  expect(test.prepareAttempt.mock.calls.map((call) => call[1].kind)).toEqual([
    'DISPATCH',
    'RECONCILIATION',
  ]);
  expect(test.settleVerifiedOutcome).toHaveBeenCalledWith(
    expect.objectContaining({
      transactionId: 'refund',
      provenance: { source: 'WEBHOOK', externalEventId: 'evt_1' },
    }),
  );
});

it('does not settle when a late response arrives after ownership changed', async () => {
  const test = setup();
  test.recordOutcome.mockResolvedValue({ kind: 'EVIDENCE_ONLY' });
  expect(await test.dispatch()).toBe(false);
  expect(test.settleVerifiedOutcome).not.toHaveBeenCalled();
});
