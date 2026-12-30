import { recoverAuthorization } from './authorization-recovery';
import type { PortInvocationControl } from './ports';

function setup() {
  const now = new Date('2026-01-01T00:00:00Z');
  const payment = {
    id: 'pay',
    bookingIntentId: 'intent',
    fulfillmentWorkflowId: 'workflow',
    stripePaymentIntentId: 'pi_test',
    stripeCustomerId: 'cus_test',
    amount: 1000,
    currency: 'usd',
    status: 'CREATED',
    attemptNumber: 1,
  };
  const claim = { workflowId: 'workflow', bookingIntentId: 'intent', fence: 2n };
  const hold = {
    outcome: 'CONFIRMED',
    rawStatus: 'requires_capture',
    capturable: true,
    amount: 1000,
    currency: 'USD',
    intentId: 'pi_test',
    observedAt: now,
    expiresAt: new Date(now.getTime() + 60000),
    linkage: {
      observedBookingIntentId: 'intent',
      observedStripeCustomerId: 'cus_test',
      observedPaymentId: 'pay',
    },
  };
  const gateway = {
    observePaymentIntent: jest.fn(async (_id: string, control: PortInvocationControl) => {
      await control.beforeInvoke();
      return hold;
    }),
  };
  const operation = { id: 'auth', status: 'PREPARED' };
  const operations = {
    prepareAttempt: jest.fn().mockResolvedValue({ id: 'read' }),
    recordOutcome: jest.fn().mockResolvedValue({ kind: 'ADVANCED' }),
  };
  const paymentEvent = { findFirst: jest.fn(), create: jest.fn() };
  const fulfillmentWorkflow = {
    findFirst: jest.fn().mockResolvedValue({ bookingIntent: { userId: 'owner', booking: null } }),
  };
  const prisma = {
    paymentEvent,
    fulfillmentWorkflow,
    providerOperation: { findFirst: jest.fn().mockResolvedValue(operation) },
  };
  const workflows = {
    runFencedTransaction: jest.fn(
      async (_claim: unknown, action: (tx: typeof prisma) => Promise<unknown>) => ({
        kind: 'APPLIED',
        value: await action(prisma),
      }),
    ),
  };
  const run = (bookingId: string | null = null) =>
    recoverAuthorization({
      payment,
      claim,
      prisma,
      workflows,
      operations,
      gateway,
      now,
      bookingId,
    } as unknown as Parameters<typeof recoverAuthorization>[0]);
  return {
    run,
    hold,
    payment,
    operation,
    operations,
    workflows,
    paymentEvent,
    fulfillmentWorkflow,
    gateway,
  };
}

describe('authorization recovery', () => {
  const key = 'FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS';
  const previous = process.env[key];
  beforeEach(() => {
    process.env[key] = '10000';
  });
  afterEach(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });

  it('reserves one stable confirmation ID under the claim and rechecks even a confirmed hold', async () => {
    const f = setup();
    const first = await f.run();
    expect(first).toEqual({ userId: 'owner', bookingId: expect.any(String) });
    expect(f.operations.recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fence: 2n }),
      expect.objectContaining({ outcome: 'CONFIRMED' }),
    );
    f.paymentEvent.findFirst.mockResolvedValue(f.paymentEvent.create.mock.calls[0][0].data);
    f.operation.status = 'CONFIRMED';
    await expect(f.run()).resolves.toEqual(first);
    expect(f.paymentEvent.create).toHaveBeenCalledTimes(1);
    expect(f.operations.prepareAttempt).toHaveBeenCalledTimes(1);
    expect(f.gateway.observePaymentIntent).toHaveBeenCalledTimes(2);
  });

  it('resumes only the canonical processing booking for this payment', async () => {
    const f = setup();
    f.payment.status = 'AUTHORIZED';
    const booking = { id: 'canonical', userId: 'owner', paymentId: 'pay', status: 'PROCESSING' };
    f.fulfillmentWorkflow.findFirst.mockResolvedValue({
      bookingIntent: { userId: 'owner', booking },
    });
    await expect(f.run('canonical')).resolves.toEqual({ bookingId: 'canonical', userId: 'owner' });
    booking.paymentId = 'other';
    await expect(f.run('canonical')).resolves.toBeNull();
    expect(f.paymentEvent.create).not.toHaveBeenCalled();
  });

  it.each(['mismatch', 'margin', 'unavailable'])('does not resume on %s', async (reason) => {
    const f = setup();
    if (reason === 'mismatch') f.hold.linkage.observedPaymentId = 'other';
    if (reason === 'margin') f.hold.observedAt = new Date(f.hold.expiresAt.getTime() - 10000);
    if (reason === 'unavailable')
      f.gateway.observePaymentIntent.mockRejectedValue(new Error('offline'));
    await expect(f.run()).resolves.toBeNull();
    expect(f.operations.recordOutcome).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ outcome: 'UNRESOLVED' }),
    );
    expect(f.paymentEvent.create).not.toHaveBeenCalled();
  });

  it('does not hand off after losing the fence during the Stripe read', async () => {
    const f = setup();
    f.operations.recordOutcome.mockResolvedValue({ kind: 'EVIDENCE_ONLY' });
    await expect(f.run()).resolves.toBeNull();
    expect(f.paymentEvent.create).not.toHaveBeenCalled();
  });
});
