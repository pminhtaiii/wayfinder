import { FulfillmentReconciliationService } from './fulfillment-reconciliation.service';

function setup() {
  const findMany = jest.fn().mockResolvedValue([{ id: 'first' }, { id: 'second' }]);
  const service = new FulfillmentReconciliationService(
    { fulfillmentWorkflow: { findMany } } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const inspect = jest.spyOn(service, 'inspect').mockResolvedValue({ outcome: 'pending' });
  return { service, inspect, findMany };
}

it('checks the rest of the batch before reporting a failed reconciliation', async () => {
  const { service, inspect } = setup();
  inspect.mockRejectedValueOnce(new Error('provider detail'));
  await expect(service.sweep()).rejects.toThrow('1 reconciliation failed');
  expect(inspect.mock.calls).toEqual([['first'], ['second']]);
  await service.sweep();
  expect(inspect).toHaveBeenCalledTimes(4);
});

it('does not start a second sweep while the previous batch owns the work', async () => {
  const { service, inspect, findMany } = setup();
  await Promise.all([service.sweep(), service.sweep()]);
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledTimes(2);
});

it('audits an operator checking a resolved case without claiming or dispatching', async () => {
  const findUnique = jest.fn().mockResolvedValue({ state: 'COMPLETED' });
  const createLog = jest.fn();
  const prisma = { fulfillmentWorkflow: { findUnique } };
  const service = new FulfillmentReconciliationService(
    prisma as never,
    {} as never,
    {} as never,
    { createLog } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  expect(await service.inspect('case', 'admin')).toEqual({ outcome: 'resolved' });
  expect(createLog).toHaveBeenCalledWith(prisma, {
    userId: 'admin',
    action: 'fulfillment_reconcile',
    resourceType: 'FulfillmentWorkflow',
    resourceId: 'case',
    metadata: { outcome: 'resolved', state: 'COMPLETED' },
  });
});

it('repairs missing first uncertainty from a prepared dispatch without repeating the dispatch', async () => {
  const startedAt = new Date('2026-11-15T00:00:00Z');
  const update = jest.fn();
  const fulfillmentWorkflow = {
    update,
    findUnique: jest
      .fn()
      .mockResolvedValue({ state: 'READY_FOR_SUPPLIER', bookingIntentId: 'intent' }),
    findFirst: jest.fn().mockResolvedValue({
      firstUncertainAt: null,
      currentPayment: { id: 'payment', paymentEvents: [] },
    }),
  };
  const prepareAttempt = jest.fn().mockResolvedValue({ id: 'read' });
  const service = new FulfillmentReconciliationService(
    {
      fulfillmentWorkflow,
      providerOperation: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'create',
          purpose: 'ORDER_CREATE',
          status: 'PREPARED',
          attempts: [{ startedAt }],
        }),
      },
    } as never,
    {
      acquireClaim: jest.fn().mockResolvedValue({ fence: 2n, ownerToken: 'claim' }),
      releaseClaim: jest.fn(),
      runFencedTransaction: async (_claim: unknown, write: (tx: unknown) => Promise<void>) => {
        await write({ fulfillmentWorkflow });
        return { kind: 'APPLIED' };
      },
    } as never,
    { prepareAttempt, recordOutcome: jest.fn().mockResolvedValue({ kind: 'ADVANCED' }) } as never,
    { createLog: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  expect(await service.inspect('workflow')).toEqual({ outcome: 'pending' });
  expect(update).toHaveBeenNthCalledWith(1, {
    where: { id: 'workflow', firstUncertainAt: null, currentPaymentId: 'payment' },
    data: { firstUncertainAt: startedAt },
  });
  expect(prepareAttempt).toHaveBeenCalledTimes(1);
  expect(prepareAttempt).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      kind: 'RECONCILIATION',
      operationId: 'create',
    }),
  );
});

it('recovers the current payment expiry after restart and never projects raw event data', async () => {
  const original = process.env.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS;
  process.env.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS = '180000';
  try {
    const authorizationExpiresAt = new Date('2026-12-29T03:00:00.000Z');
    const metadata = {
      authorizationExpiresAt: authorizationExpiresAt.toISOString(),
      hidden: 'private',
    };
    const row = {
      id: 'case',
      firstUncertainAt: new Date('2026-12-29T02:55:00.000Z'),
      currentPayment: { id: 'payment', paymentEvents: [{ metadata }] },
    };
    const update = jest.fn();
    const fulfillmentWorkflow = {
      findMany: jest.fn().mockResolvedValue([row]),
      findUnique: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(row),
      update,
    };
    const service = new FulfillmentReconciliationService(
      { fulfillmentWorkflow, providerOperation: { findFirst: jest.fn() } } as never,
      {
        acquireClaim: jest.fn().mockResolvedValue({ fence: 1n, ownerToken: 'owned' }),
        releaseClaim: jest.fn(),
        runFencedTransaction: async (_claim: unknown, write: (tx: unknown) => Promise<void>) => {
          await write({ fulfillmentWorkflow });
          return { kind: 'APPLIED' };
        },
      } as never,
      {} as never,
      { createLog: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const expected = {
      id: row.id,
      firstUncertainAt: row.firstUncertainAt,
      authorizationExpiresAt,
      recoveryMarginMs: 180000,
    };
    expect(await service.list()).toEqual([expected]);
    expect(await service.detail(row.id)).toEqual(expected);
    const now = new Date('2026-12-29T02:57:01.000Z');
    jest.spyOn(service, 'now').mockReturnValue(now);
    expect(await service.inspect(row.id)).toEqual({ outcome: 'pending' });
    expect(update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        escalatedAt: new Date('2026-12-29T02:57:00.000Z'),
        lastReconciledAt: now,
        nextReconcileAt: new Date('2026-12-29T02:58:01.000Z'),
      },
    });
  } finally {
    if (original === undefined)
      delete process.env.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS;
    else process.env.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS = original;
  }
});
