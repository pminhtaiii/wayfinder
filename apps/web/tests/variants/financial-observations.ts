import { expect } from '@playwright/test';
import type { ProviderOperationPurpose, ProviderOperationStatus } from '@prisma/client';
import type { FinancialContext } from './financial-case';

export async function operation(ctx: FinancialContext, purpose: ProviderOperationPurpose) {
  const entries = (await ctx.journal()).filter((item) => item.purpose === purpose);
  expect(entries).toHaveLength(1);
  return entries[0];
}

export async function waitForOperation(
  ctx: FinancialContext,
  purpose: ProviderOperationPurpose,
  status: ProviderOperationStatus,
) {
  await expect
    .poll(
      async () =>
        (await ctx.journal()).filter((op) => op.purpose === purpose).map((op) => op.status),
      { timeout: 90000 },
    )
    .toEqual([status]);
}

export async function pending(ctx: FinancialContext) {
  await expect(ctx.status).toContainText('Waiting for payment and booking confirmation', {
    timeout: 30000,
  });
  expect(
    await ctx.db.booking.count({ where: { bookingIntentId: ctx.intent.id, status: 'CONFIRMED' } }),
  ).toBe(0);
}

export async function noCapture(ctx: FinancialContext, status: string) {
  const stripe = await ctx.stripe();
  expect(stripe.paymentIntents).toMatchObject([
    { status, amount: ctx.amount, captureMethod: 'manual' },
  ]);
  expect(stripe.refunds).toHaveLength(0);
  expect((await ctx.journal()).some((op) => op.purpose === 'CAPTURE')).toBe(false);
  expect(
    await ctx.db.payment.count({ where: { bookingIntentId: ctx.intent.id, status: 'SUCCEEDED' } }),
  ).toBe(0);
}

export async function confirmed(ctx: FinancialContext) {
  await expect(ctx.status).toHaveText('Booking confirmed. Payment received.', { timeout: 90000 });
  const stripe = await ctx.stripe();
  const supplier = await ctx.supplier();
  expect(stripe.paymentIntents).toMatchObject([
    { status: 'succeeded', amount: ctx.amount, captureMethod: 'manual' },
  ]);
  expect(stripe.sideEffectCount).toBe(4);
  expect(stripe.captureRequests).toBe(1);
  expect(stripe.refunds).toHaveLength(0);
  expect(supplier.orders).toMatchObject([{ status: 'ACTIVE' }]);
  expect(supplier.sideEffectCount).toBe(ctx.initialSupplier.sideEffectCount + 1);
  const booking = await ctx.db.booking.findUniqueOrThrow({
    where: { bookingIntentId: ctx.intent.id },
  });
  expect(booking.status).toBe('CONFIRMED');
  expect(booking.supplierOrderId).toBe(supplier.orders[0].id);
  const payment = await ctx.db.payment.findMany({
    where: { bookingIntentId: ctx.intent.id },
    select: { id: true, status: true, stripePaymentIntentId: true },
  });
  expect(payment).toEqual([
    {
      id: booking.paymentId,
      status: 'SUCCEEDED',
      stripePaymentIntentId: stripe.paymentIntents[0].id,
    },
  ]);
  for (const [purpose, id] of [
    ['ORDER_CREATE', supplier.orders[0].id],
    ['CAPTURE', stripe.paymentIntents[0].id],
  ] as const) {
    const op = await operation(ctx, purpose);
    expect(op.status).toBe('CONFIRMED');
    expect(op.providerObjectId).toBe(id);
    expect(op.attempts.filter((a) => a.kind === 'DISPATCH')).toHaveLength(1);
  }
}
