import { expect } from '@playwright/test';
import type { FinancialContext } from '../variants/financial-case';

export const queue = '/admin/booking-reconciliation';

export async function authenticate(ctx: FinancialContext, admin = false) {
  const { db, run, page } = ctx;
  const { email, password } = run.customer;
  const login = admin ? 'operator-' + email : email;
  if (admin) {
    const source = await db.user.findUniqueOrThrow({ where: { id: run.customer.id } });
    await db.user.create({ data: { email: login, password: source.password, role: 'ADMIN' } });
  }
  const response = await page.request.post(run.apiUrl + '/api/auth/login', {
    data: { email: login, password },
    maxRedirects: 0,
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  const token = body.token ?? body.data?.token;
  if (typeof token !== 'string' || !token) throw Error('Missing local login token');
  return { Authorization: 'Bearer ' + token };
}

export function workflow(ctx: FinancialContext) {
  return ctx.db.fulfillmentWorkflow.findUniqueOrThrow({
    where: { bookingIntentId: ctx.intent.id },
  });
}

export async function create(
  ctx: FinancialContext,
  headers: { Authorization: string },
  key: string,
) {
  const response = await ctx.page.request.post(ctx.run.apiUrl + '/api/bookings/payment/create', {
    headers: { ...headers, 'Idempotency-Key': key },
    maxRedirects: 0,
    data: {
      bookingIntentId: ctx.intent.id,
      ancillarySelectionId: ctx.selection.id,
      ancillarySelectionVersion: ctx.selection.version,
    },
  });
  return response.status();
}

export async function heldOrder(ctx: FinancialContext) {
  await ctx.fault('DUFFEL', 'ORDER_CREATE', 'HELD_LATE_RESPONSE');
  await ctx.pay.click();
  await expect
    .poll(async () => (await ctx.supplier()).pendingResponseIds.length, { timeout: 90000 })
    .toBe(1);
  expect((await ctx.stripe()).paymentIntents.map((p) => p.status)).toEqual(['requires_capture']);
  return (await ctx.supplier()).pendingResponseIds[0];
}

export async function deliver(ctx: FinancialContext) {
  const events = (await ctx.stripe()).pendingEventIds;
  expect(events.length).toBeGreaterThan(0);
  for (const id of events) {
    const result = await ctx.owner.driver.releaseEvent(ctx.run.runId, id, 2, [1, 0]);
    expect(result.acceptedStatuses).toHaveLength(2);
    expect(result.acceptedStatuses.every((s) => s >= 200 && s < 300)).toBe(true);
  }
}

export async function confirmed(ctx: FinancialContext) {
  await expect.poll(async () => (await workflow(ctx)).state, { timeout: 90000 }).toBe('COMPLETED');
  expect((await ctx.stripe()).paymentIntents.map((p) => p.status)).toEqual(['succeeded']);
  expect((await ctx.stripe()).refunds).toHaveLength(0);
  expect((await ctx.supplier()).orders.map((o) => o.status)).toEqual(['ACTIVE']);
  expect(
    await ctx.db.booking.count({ where: { bookingIntentId: ctx.intent.id, status: 'CONFIRMED' } }),
  ).toBe(1);
  expect(
    await ctx.db.payment.count({ where: { bookingIntentId: ctx.intent.id, status: 'SUCCEEDED' } }),
  ).toBe(1);
}
