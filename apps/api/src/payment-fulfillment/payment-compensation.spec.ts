import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { PaymentMethodService } from '@/payment/payment-method.service';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/audit/audit.service';
import { FLIGHT_SEARCH_PORT } from '@/supplier/search/flight-search.port';
import { PAYMENT_GATEWAY_PORT, FULFILLMENT_GATEWAY_PORT } from './ports';
import { ConflictException, ForbiddenException, HttpStatus } from '@nestjs/common';
import type { SagaOwnership } from '@/idempotency/payment-idempotency.service';
import type { PortInvocationControl } from './ports';
import { PaymentFulfillmentSaga } from './payment-fulfillment.saga';

const dto = { paymentId: 'payment', bookingId: 'booking' };
const ownership: SagaOwnership = {
  key: 'key',
  userId: 'owner',
  requestPath: '/api/bookings/payment/confirm',
  requestHash: 'hash',
  lockedAt: new Date(),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(point = 'duffel_order_created') {
  const intent = { id: 'intent', userId: ownership.userId, passengers: [], paymentAttemptCount: 1 };
  const row = {
    id: dto.paymentId,
    amount: 4299,
    currency: 'EUR',
    stripePaymentIntentId: 'hold',
    bookingIntentId: intent.id,
    bookingIntent: intent,
    ancillarySelectionId: null,
    ancillarySelection: null,
    status: point === 'started' ? 'CREATED' : 'AUTHORIZED',
  };
  const evidence = { id: 'order', bookingReference: 'booking-ref' };
  const booking = { id: dto.bookingId, userId: ownership.userId };
  const db = {
    payment: {
      findUnique: jest.fn().mockImplementation(() => ({ ...row })),
      updateMany: jest.fn().mockImplementation(({ data }) => {
        row.status = data.status;
        return { count: 1 };
      }),
    },
    paymentEvent: {
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue({ metadata: evidence }),
    },
    bookingIntent: {
      findUnique: jest.fn().mockResolvedValue(intent),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    booking: {
      findFirst: jest.fn().mockResolvedValue(booking),
      findUnique: jest.fn().mockResolvedValue(booking),
    },
    ledgerEntry: { createMany: jest.fn() },
  };
  const tx = jest.fn(async (run: (client: typeof db) => Promise<void>) => run(db));
  const payment = {
    authorizeHold: jest.fn().mockResolvedValue({ status: 'authorized' }),
    capturePayment: jest.fn().mockRejectedValue(new Error('declined')),
    voidHold: jest.fn().mockResolvedValue({ success: true }),
  };
  const supplier = {
    createOrder: jest.fn().mockResolvedValue({ evidence }),
    cancelOrder: jest.fn().mockResolvedValue({ success: true, status: 'CONFIRMED' }),
    retrieveOrderSnapshot: jest.fn().mockResolvedValue({}),
  };
  const lifecycle = {
    createBooking: jest.fn().mockResolvedValue(booking),
    confirmBooking: jest.fn(),
    updateToFailed: jest.fn(),
  };
  const completed = deferred<unknown>();
  const keys = {
    computeHash: jest.fn().mockReturnValue(ownership.requestHash),
    acquireOrReplay: jest
      .fn()
      .mockResolvedValue({ status: 'acquired', lockedAt: ownership.lockedAt }),
    getResumePoint: jest.fn().mockImplementation(() => point),
    assertOwned: jest.fn().mockResolvedValue(undefined),
    advanceSagaCheckpoint: jest.fn().mockImplementation((_owner, next) => {
      point = next;
    }),
    completeSagaKeyAtomic: jest.fn().mockImplementation((_owner, _code, response) => {
      keys.acquireOrReplay.mockResolvedValue({
        status: 'replay',
        responseBody: JSON.stringify(response),
      });
      completed.resolve(response);
    }),
  };
  const module = await Test.createTestingModule({
    providers: [
      PaymentFulfillmentSaga,
      { provide: PAYMENT_GATEWAY_PORT, useValue: payment },
      { provide: FULFILLMENT_GATEWAY_PORT, useValue: supplier },
      { provide: PaymentIdempotencyService, useValue: keys },
      { provide: PaymentMethodService, useValue: {} },
      { provide: BookingLifecycleService, useValue: lifecycle },
      { provide: PrismaService, useValue: { ...db, $transaction: tx } },
      { provide: AuditService, useValue: { createLog: jest.fn() } },
      { provide: FLIGHT_SEARCH_PORT, useValue: { normalizeStoredFlightSnapshot: jest.fn() } },
    ],
  }).compile();
  const saga = module.get(PaymentFulfillmentSaga);
  const run = (userId = ownership.userId) => saga.confirmPayment(dto, ownership.key, userId);
  const recover = () =>
    saga.handleBackgroundError(
      row.id,
      ownership.key,
      ownership.userId,
      ownership,
      new Error('failure'),
    );
  return { saga, row, db, tx, payment, supplier, lifecycle, keys, completed, run, recover };
}

it('refuses a foreign owner before mutating a booking or gateway', async () => {
  const f = await fixture('started');
  await expect(f.run('other')).rejects.toBeInstanceOf(ForbiddenException);
  expect(f.lifecycle.createBooking).not.toHaveBeenCalled();
  expect(f.tx).not.toHaveBeenCalled();
  expect(f.payment.authorizeHold).not.toHaveBeenCalled();
  expect(f.payment.voidHold).not.toHaveBeenCalled();
  expect(f.supplier.cancelOrder).not.toHaveBeenCalled();
});

it('keeps a timed out confirmation running once and replays only the completed result', async () => {
  const f = await fixture('started');
  const capture = deferred<{ success: true; status: 'succeeded' }>();
  f.payment.capturePayment.mockReturnValue(capture.promise);
  f.saga.timeoutMs = 5;
  await expect(f.run()).resolves.toMatchObject({ status: 'PENDING' });
  expect(f.keys.completeSagaKeyAtomic).not.toHaveBeenCalled();
  capture.resolve({ success: true, status: 'succeeded' });
  const result = await f.completed.promise;
  expect(result).toMatchObject({ success: true, paymentId: dto.paymentId });
  await expect(f.run()).resolves.toEqual(result);
  expect(f.keys.advanceSagaCheckpoint.mock.calls.map(([, point]) => point)).toEqual([
    'stripe_authorized',
    'duffel_order_created',
    'captured',
  ]);
  expect(f.keys.completeSagaKeyAtomic).toHaveBeenCalledTimes(1);
  expect(f.payment.authorizeHold).toHaveBeenCalledTimes(1);
  expect(f.supplier.createOrder).toHaveBeenCalledTimes(1);
  expect(f.payment.capturePayment).toHaveBeenCalledTimes(1);
  expect(f.lifecycle.confirmBooking).toHaveBeenCalledTimes(1);
  expect(f.db.ledgerEntry.createMany).toHaveBeenCalledTimes(1);
  const amount = expect.objectContaining({ amount: f.row.amount, currency: f.row.currency });
  expect(f.db.ledgerEntry.createMany).toHaveBeenCalledWith({ data: [amount, amount] });
});

it('retries snapshot persistence from captured without a second order or capture', async () => {
  const f = await fixture('started');
  f.payment.capturePayment.mockResolvedValue({ success: true, status: 'succeeded' });
  f.supplier.retrieveOrderSnapshot.mockRejectedValueOnce(new Error('unavailable'));
  await expect(f.run()).rejects.toThrow('unavailable');
  expect(f.keys.completeSagaKeyAtomic).not.toHaveBeenCalled();
  await expect(f.run()).resolves.toMatchObject({ success: true });
  expect(f.payment.capturePayment).toHaveBeenCalledTimes(1);
  expect(f.supplier.createOrder).toHaveBeenCalledTimes(1);
  expect(f.keys.completeSagaKeyAtomic).toHaveBeenCalledTimes(1);
});

describe.each(['foreground', 'background'])('%s compensation', (path) => {
  async function fail(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
    if (path === 'foreground') {
      await expect(f.run()).rejects.toMatchObject({ status: HttpStatus.BAD_GATEWAY });
    } else {
      await f.recover();
    }
  }

  it.each(['CONFIRMED', 'PENDING', 'DENIED'])(
    'requires supplier confirmation (%s)',
    async (status) => {
      const f = await fixture();
      f.supplier.cancelOrder.mockResolvedValue({ success: status !== 'DENIED', status });
      await fail(f);
      expect(f.supplier.cancelOrder).toHaveBeenCalledTimes(1);
      expect(f.supplier.cancelOrder).toHaveBeenCalledWith('order', expect.anything());
      const confirmed = status === 'CONFIRMED';
      expect(f.payment.voidHold).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(f.row.status).toBe(confirmed ? 'CANCELLED' : 'AUTHORIZED');
      expect(f.keys.completeSagaKeyAtomic).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(f.db.paymentEvent.create).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        expect(f.db.paymentEvent.create).toHaveBeenCalledWith({
          data: {
            paymentId: dto.paymentId,
            amount: f.row.amount,
            createdBy: ownership.userId,
            eventType: 'payment_cancelled',
            previousStatus: 'AUTHORIZED',
            newStatus: 'CANCELLED',
            source: 'API',
          },
        });
      }
    },
  );

  it('does not repeat a background void for an already voided hold', async () => {
    const f = await fixture();
    f.payment.authorizeHold.mockResolvedValue({ status: 'voided' });
    await fail(f);
    expect(f.payment.voidHold).toHaveBeenCalledTimes(path === 'foreground' ? 1 : 0);
    expect(f.row.status).toBe('CANCELLED');
  });

  it('does not compensate when reconciliation is inconclusive', async () => {
    const f = await fixture();
    f.payment.authorizeHold.mockResolvedValue({ status: 'nonfinal', rawStatus: 'processing' });
    await fail(f);
    expect(f.supplier.cancelOrder).not.toHaveBeenCalled();
    expect(f.payment.voidHold).not.toHaveBeenCalled();
    expect(f.tx).not.toHaveBeenCalled();
    expect(f.keys.completeSagaKeyAtomic).not.toHaveBeenCalled();
  });

  it('respects a late successful capture', async () => {
    const f = await fixture();
    f.payment.authorizeHold.mockResolvedValue({ status: 'captured' });
    if (path === 'foreground') await expect(f.run()).resolves.toMatchObject({ success: true });
    else await f.recover();
    expect(f.keys.advanceSagaCheckpoint).toHaveBeenCalledWith(ownership, 'captured');
    expect(f.supplier.cancelOrder).not.toHaveBeenCalled();
    expect(f.payment.voidHold).not.toHaveBeenCalled();
    expect(f.lifecycle.updateToFailed).not.toHaveBeenCalled();
  });

  it('stops at the ownership fence before supplier cancellation', async () => {
    const f = await fixture();
    const effect = jest.fn();
    f.keys.assertOwned.mockRejectedValue(new ConflictException('ownership lost'));
    f.supplier.cancelOrder.mockImplementation(
      async (_id: string, control: PortInvocationControl) => {
        await control.beforeInvoke?.();
        effect();
      },
    );
    if (path === 'foreground') await expect(f.run()).rejects.toThrow('ownership lost');
    else await f.recover();
    expect(effect).not.toHaveBeenCalled();
    expect(f.payment.voidHold).not.toHaveBeenCalled();
    expect(f.tx).not.toHaveBeenCalled();
    expect(f.keys.completeSagaKeyAtomic).not.toHaveBeenCalled();
  });

  it('retains a success racing into the compensation transaction', async () => {
    const f = await fixture();
    f.db.payment.updateMany.mockImplementationOnce(() => {
      f.row.status = 'SUCCEEDED';
      return { count: 0 };
    });
    if (path === 'foreground') await expect(f.run()).resolves.toMatchObject({ success: true });
    else await f.recover();
    expect(f.keys.completeSagaKeyAtomic).toHaveBeenCalledWith(
      ownership,
      HttpStatus.OK,
      expect.objectContaining({ success: true, duffelOrderId: 'order' }),
    );
    expect(f.lifecycle.updateToFailed).not.toHaveBeenCalled();
    expect(f.db.paymentEvent.create).not.toHaveBeenCalled();
    expect(f.db.bookingIntent.updateMany).not.toHaveBeenCalled();
  });
});
