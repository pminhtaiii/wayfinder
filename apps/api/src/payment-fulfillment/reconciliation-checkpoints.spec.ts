import { ConflictException } from '@nestjs/common';
import { FulfillmentReconciliationService } from './fulfillment-reconciliation.service';
import { readLinkedOrder } from './supplier-reconciliation';
import { recoverAuthorization } from './authorization-recovery';

jest.mock('./supplier-reconciliation');
jest.mock('./authorization-recovery');

function interrupted(state: string, legs: object[]) {
  const authorizing = state === 'AUTHORIZING';
  const row = {
    state,
    bookingIntentId: 'intent',
    bookingId: authorizing ? null : 'booking',
    firstUncertainAt: new Date(),
    currentPayment: {
      id: 'payment',
      bookingIntentId: 'intent',
      paymentEvents: [],
      status: authorizing ? 'CREATED' : 'AUTHORIZED',
    },
  };
  const db = {
    fulfillmentWorkflow: {
      findUnique: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn(),
    },
    bookingIntent: { findUniqueOrThrow: jest.fn().mockResolvedValue({ userId: 'user' }) },
    providerOperation: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue(legs) },
    providerAttempt: { findFirst: jest.fn().mockResolvedValue({ id: 'attempt' }) },
    paymentEvent: { findFirst: jest.fn(), create: jest.fn() },
  };
  const workflows = {
    acquireClaim: jest.fn().mockResolvedValue({ ownerToken: 'owner', fence: 2n }),
    releaseClaim: jest.fn().mockResolvedValue(true),
    runFencedTransaction: async (_claim: unknown, write: (tx: unknown) => Promise<void>) => {
      await write(db);
      return { kind: 'APPLIED' };
    },
  };
  const saga = { confirmPayment: jest.fn(), reconcileRejection: jest.fn().mockResolvedValue(true) };
  const service = new FulfillmentReconciliationService(
    db as never,
    workflows as never,
    {} as never,
    { createLog: jest.fn() } as never,
    saga as never,
    {} as never,
    {} as never,
  );
  return { db, saga, service, workflows };
}

const order = {
  id: 'create',
  purpose: 'ORDER_CREATE',
  status: 'CONFIRMED',
  providerObjectId: 'ord',
};

it.each(['SUPPLIER_UNCERTAIN', 'SUPPLIER_CONFIRMED'])(
  'restores missing supplier evidence before resuming from %s',
  async (state) => {
    const { db, service, saga } = interrupted(state, [order]);
    jest.mocked(readLinkedOrder).mockResolvedValueOnce({ id: 'ord', bookingReference: 'ref' });
    await service.inspect('case');
    expect(db.paymentEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'duffel_order_created',
        metadata: { id: 'ord', bookingReference: 'ref' },
      }),
    });
    expect(saga.confirmPayment).toHaveBeenCalledTimes(1);
  },
);

it('refuses to resume with evidence for a different order', async () => {
  const { db, service, saga } = interrupted('SUPPLIER_UNCERTAIN', [order]);
  jest.mocked(readLinkedOrder).mockResolvedValueOnce({ id: 'other' });
  await expect(service.inspect('case')).rejects.toThrow('Missing linked order evidence');
  expect(db.paymentEvent.create).not.toHaveBeenCalled();
  expect(saga.confirmPayment).not.toHaveBeenCalled();
});

it.each(['ORDER_CREATE', 'CAPTURE'])(
  'recovers the compensation checkpoint after %s rejection',
  async (purpose) => {
    const failed = { purpose, status: 'DEFINITIVE_FAILURE' };
    const { db, service, saga } =
      purpose === 'CAPTURE'
        ? interrupted('CAPTURE_UNCERTAIN', [order, failed])
        : interrupted('SUPPLIER_UNCERTAIN', [failed]);
    await service.inspect('case');
    expect(db.fulfillmentWorkflow.update).toHaveBeenCalledWith({
      where: { id: 'case' },
      data: expect.objectContaining({ state: 'COMPENSATING' }),
    });
    expect(saga.reconcileRejection).toHaveBeenCalledTimes(1);
    expect(saga.confirmPayment).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'resumes verified authorization after claim release (unsent order: %s)',
  async (allocated) => {
    const { service, workflows, saga } = interrupted(
      'AUTHORIZING',
      allocated ? [{ purpose: 'ORDER_CREATE', status: 'NOT_STARTED' }] : [],
    );
    jest
      .mocked(recoverAuthorization)
      .mockResolvedValueOnce({ bookingId: 'booking', userId: 'user' });
    await service.inspect('case');
    expect(saga.confirmPayment).toHaveBeenCalledWith(
      { bookingId: 'booking', paymentId: 'payment' },
      'resume:case:payment',
      'user',
    );
    expect(workflows.releaseClaim.mock.invocationCallOrder[0]).toBeLessThan(
      saga.confirmPayment.mock.invocationCallOrder[0],
    );
  },
);

it.each([false, true])(
  'only accepts a cancelled hold handoff if committed: %s',
  async (committed) => {
    const { db, service, saga } = interrupted('SUPPLIER_CONFIRMED', [order]);
    db.paymentEvent.findFirst.mockResolvedValue({ metadata: { id: 'ord' } });
    const original = db.fulfillmentWorkflow.findFirst.getMockImplementation()!;
    db.fulfillmentWorkflow.findFirst
      .mockImplementationOnce(original)
      .mockResolvedValueOnce(committed ? { id: 'case' } : null);
    saga.confirmPayment.mockRejectedValue(new ConflictException('Authorization requires review'));
    const result = service.inspect('case');
    if (committed) await expect(result).resolves.toEqual({ outcome: 'pending' });
    else await expect(result).rejects.toThrow('Authorization requires review');
  },
);
