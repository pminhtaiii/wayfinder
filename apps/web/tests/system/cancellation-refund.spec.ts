import { qualityDatabase, registerTraveler } from './traveler';
import { createHmac, randomUUID } from 'node:crypto';
import { expect, test as base, type Page, type APIRequestContext } from '@playwright/test';
import type { PrismaClient } from '@prisma/client';

const api = 'http://127.0.0.1:3001';
const web = 'http://localhost:3000';
const control = api + '/test/quality';

const test = base.extend<{ db: PrismaClient }>({
  db: async ({ request }, provide) => {
    const db = qualityDatabase();
    try {
      await setMode(request, 'normal');
      await provide(db);
    } finally {
      await db.$disconnect();
      await setMode(request, 'normal');
    }
  },
});

async function setMode(request: APIRequestContext, mode: 'normal' | 'failed') {
  expect((await request.post(control + '/mode', { data: { mode } })).ok()).toBe(true);
}

async function evidence(request: APIRequestContext) {
  const response = await request.get(control + '/evidence');
  expect(response.ok()).toBe(true);
  const record = await response.json();
  for (const key of ['quotes', 'confirmations', 'refunds', 'refundEffects']) {
    expect(Number.isSafeInteger(record[key])).toBe(true);
  }
  return {
    quotes: Number(record.quotes),
    confirmations: Number(record.confirmations),
    refunds: Number(record.refunds),
    refundEffects: Number(record.refundEffects),
    lastRefundKey: record.lastRefundKey,
    lastRefundAmount: record.lastRefundAmount,
  };
}

async function register(page: Page, db: PrismaClient) {
  const email = await registerTraveler(page.request);
  return db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
}

// Seed only the completed purchase. Every quote and cancellation uses the authenticated application.
async function confirmedBooking(page: Page, db: PrismaClient) {
  const { id: userId } = await register(page, db);
  const departureAt = new Date(Date.now() + 48 * 3600_000);
  const expiresAt = new Date(Date.now() + 3600_000);
  const stripePaymentIntentId = 'pi_' + randomUUID();
  const supplierOrderId = 'ord_' + randomUUID();
  const intent = await db.bookingIntent.create({
    data: {
      userId,
      supplierOfferId: 'off_' + randomUUID(),
      status: 'CONFIRMED',
      originalPrice: '125.50',
      confirmedPrice: '125.50',
      currency: 'USD',
      pricedAt: new Date(),
      origin: 'SGN',
      destination: 'HAN',
      departureDate: departureAt,
      cabinClass: 'economy',
      adults: 1,
      children: 0,
      infants: 0,
      rawOfferSnapshot: {},
      intentExpiresAt: expiresAt,
    },
  });
  const key = await db.idempotencyKey.create({
    data: {
      key: randomUUID(),
      requestHash: randomUUID(),
      customerId: userId,
      requestPath: '/api/bookings/payment/confirm',
      expiresAt,
    },
  });
  const payment = await db.payment.create({
    data: {
      bookingIntentId: intent.id,
      attemptNumber: 1,
      idempotencyKeyId: key.id,
      stripePaymentIntentId,
      amount: 12550,
      currency: 'USD',
      status: 'SUCCEEDED',
    },
  });
  const booking = await db.booking.create({
    data: {
      userId,
      bookingIntentId: intent.id,
      paymentId: payment.id,
      totalAmount: '125.50',
      currency: 'USD',
      status: 'CONFIRMED',
      departureAt,
      supplierOrderId,
      cancellationDeadline: expiresAt,
      cancellationRefundable: true,
    },
  });
  const detail = web + '/bookings/' + booking.id;
  const endpoint = web + '/api/booking-management/bookings/' + booking.id + '/cancellation';
  return {
    id: booking.id,
    userId,
    paymentId: payment.id,
    supplierOrderId,
    stripePaymentIntentId,
    detail,
    endpoint,
  };
}

type Purchase = Awaited<ReturnType<typeof confirmedBooking>>;

async function openQuote(page: Page, booking: Purchase) {
  await page.goto(booking.detail);
  const receipt = page.waitForResponse(
    (res) => res.url() === booking.endpoint + '/quote' && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Cancel booking', exact: true }).click();
  const response = await receipt;
  expect(response.ok()).toBe(true);
  const quote = await response.json();
  expect(quote).toMatchObject({
    bookingId: booking.id,
    quoteId: 'quote-' + booking.supplierOrderId,
    currency: 'USD',
    nonRefundableAncillaryCurrency: 'USD',
    refundable: true,
  });
  expect(Number(quote.refundAmount)).toBe(100);
  expect(Number(quote.nonRefundableAncillaryAmount)).toBe(5);
  const usd = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'USD' });
  for (const [label, amount] of [
    ['Refund Amount:', 100],
    ['Non-refundable Extras:', 5],
    ['Penalty / Fees:', 25.5],
  ] as const) {
    const row = page.getByText(label, { exact: true }).locator('..');
    await expect(row).toContainText(usd.format(amount));
  }
  return String(quote.quoteId);
}

async function confirm(page: Page, booking: Purchase) {
  const confirm = page.getByRole('button', { name: 'Confirm Cancellation', exact: true });
  await expect(confirm).toBeDisabled();
  await page.getByRole('checkbox', { name: /I understand that this action/ }).check();
  const result = page.waitForResponse(
    (res) => res.url() === booking.endpoint && res.request().method() === 'POST',
  );
  await confirm.click();
  return result;
}

async function expectStatus(
  page: Page,
  booking: Purchase,
  bookingStatus: string,
  refundStatus: string,
) {
  await page.reload();
  // A poll from the previous document can finish during reload. Read the new document's UI first.
  await expect(page.getByText(bookingStatus, { exact: true })).toBeVisible();
  const response = await page.request.get(booking.endpoint);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    bookingId: booking.id,
    bookingStatus,
    refundStatus,
  });
  const badge =
    bookingStatus === 'CANCELLED_AND_REFUNDED'
      ? 'Cancelled & Refunded'
      : bookingStatus === 'CANCELLED_PENDING_REFUND'
        ? 'Refund Pending'
        : 'Refund Failed';
  await expect(page.getByText(badge, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel booking', exact: true })).toHaveCount(0);
  if (bookingStatus !== 'CANCELLED_AND_REFUNDED') {
    await expect(page.getByText(/CANCELLED_AND_REFUNDED|Cancelled & Refunded/i)).toHaveCount(0);
  }
}

async function settlement(db: PrismaClient, booking: Purchase) {
  const rows = await db.cancellationRefundObligation.findMany({
    where: { bookingId: booking.id },
    include: { refunds: { include: { idempotencyKey: { select: { key: true } } } } },
  });
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row).toMatchObject({
    totalAmount: 10000,
    airlineRefundAmount: 10000,
    currency: 'USD',
    paymentId: booking.paymentId,
  });
  return row;
}

async function credits(db: PrismaClient, booking: Purchase) {
  const entries = await db.ledgerEntry.findMany({
    where: {
      paymentId: booking.paymentId,
      entryType: 'CREDIT',
      refundTransactionId: { not: null },
    },
    select: { amount: true, currency: true, refundTransactionId: true },
  });
  return entries;
}

if (process.env.QUALITY_032 === 'true' && process.env.QUALITY_LANE === 'booking') {
  test('a foreign account and an expired quote cannot cancel a confirmed booking', async ({
    page,
    db,
    browser,
    request,
  }) => {
    const booking = await confirmedBooking(page, db);
    const quoteId = await openQuote(page, booking);
    const before = await evidence(request);
    const other = await browser.newContext();
    try {
      await register(await other.newPage(), db);
      expect((await other.request.get(booking.endpoint)).status()).toBe(403);
      expect((await other.request.post(booking.endpoint + '/quote')).status()).toBe(403);
      expect((await other.request.post(booking.endpoint, { data: { quoteId } })).status()).toBe(
        403,
      );
    } finally {
      await other.close();
    }
    await db.booking.update({
      where: { id: booking.id },
      data: { cancellationDeadline: new Date(Date.now() - 1000) },
    });
    expect((await confirm(page, booking)).status()).toBe(400);
    expect(await evidence(request)).toEqual(before);
    const stored = await db.booking.findUniqueOrThrow({
      where: { id: booking.id },
      select: { userId: true, status: true, cancellationRefundObligation: true },
    });
    expect(stored).toEqual({
      userId: booking.userId,
      status: 'CONFIRMED',
      cancellationRefundObligation: null,
    });
    expect(await db.refund.count({ where: { paymentId: booking.paymentId } })).toBe(0);
  });

  test('the quoted refund survives reload and replay with a single credit', async ({
    page,
    db,
    request,
  }) => {
    const booking = await confirmedBooking(page, db);
    const before = await evidence(request);
    const quoteId = await openQuote(page, booking);
    expect((await confirm(page, booking)).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Cancellation Status' })).toBeVisible();
    const replay = await page.request.post(booking.endpoint, { data: { quoteId } });
    expect(replay.status()).toBe(200);
    await expectStatus(page, booking, 'CANCELLED_AND_REFUNDED', 'SUCCEEDED');
    const row = await settlement(db, booking);
    const key = `cancellation-refund:${row.id}:1`;
    expect(row.refunds).toHaveLength(1);
    expect(row.refunds[0]).toMatchObject({
      status: 'SUCCEEDED',
      amount: 10000,
      currency: 'USD',
      idempotencyKey: { key },
    });
    expect(await credits(db, booking)).toEqual([
      { amount: 10000, currency: 'USD', refundTransactionId: row.refunds[0].id },
    ]);
    expect(await evidence(request)).toMatchObject({
      quotes: before.quotes + 1,
      confirmations: before.confirmations + 1,
      refunds: before.refunds + 1,
      refundEffects: before.refundEffects + 1,
      lastRefundKey: key,
      lastRefundAmount: 10000,
    });
  });

  test('a declined refund still requires attention after reload', async ({ page, db, request }) => {
    const booking = await confirmedBooking(page, db);
    await openQuote(page, booking);
    await setMode(request, 'failed');
    const before = await evidence(request);
    expect((await confirm(page, booking)).status()).toBe(503);
    await expectStatus(
      page,
      booking,
      'REFUND_FAILED_NEEDS_ATTENTION',
      'REFUND_FAILED_NEEDS_ATTENTION',
    );
    const row = await settlement(db, booking);
    expect(row.refunds.map((r) => r.status)).toEqual(['REFUND_FAILED_NEEDS_ATTENTION']);
    expect(await credits(db, booking)).toEqual([]);
    expect(await evidence(request)).toMatchObject({
      confirmations: before.confirmations + 1,
      refunds: before.refunds + 1,
      refundEffects: before.refundEffects,
    });
  });

  test('only distinct signed settlements cover the refund obligation', async ({
    page,
    db,
    request,
  }) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw Error('Missing local webhook verification secret');
    const booking = await confirmedBooking(page, db);
    // Resume after airline confirmation with two payments still outstanding.
    await db.booking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED_PENDING_REFUND',
        customerRefundAmount: '100.00',
        airlineRefundAmount: '100.00',
      },
    });
    const obligation = await db.cancellationRefundObligation.create({
      data: {
        bookingId: booking.id,
        paymentId: booking.paymentId,
        totalAmount: 10000,
        airlineRefundAmount: 10000,
        currency: 'USD',
      },
    });
    async function pending(index: number, amount: number) {
      const key = await db.idempotencyKey.create({
        data: {
          key: `cancellation-refund:${obligation.id}:${index}`,
          customerId: booking.userId,
          requestHash: randomUUID(),
          requestPath: `/api/bookings/${booking.id}/cancellation`,
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });
      return db.refund.create({
        data: {
          paymentId: booking.paymentId,
          cancellationRefundObligationId: obligation.id,
          idempotencyKeyId: key.id,
          amount,
          currency: 'USD',
          triggerType: 'SYSTEM_AUTOMATED',
          status: 'REFUND_PENDING',
          stripeRefundId: 're_' + randomUUID(),
        },
      });
    }
    const first = await pending(1, 6000);
    const second = await pending(2, 4000);
    await page.goto(booking.detail);
    await expect(page.getByRole('heading', { name: 'Cancellation Status' })).toBeVisible();
    await expectStatus(page, booking, 'CANCELLED_PENDING_REFUND', 'REFUND_PENDING');
    expect(await credits(db, booking)).toEqual([]);

    const deliver = async (refund: typeof first, eventId: string, valid = true) => {
      const body = JSON.stringify({
        id: eventId,
        type: 'charge.refunded',
        object: 'event',
        livemode: false,
        data: {
          object: {
            id: 'ch_' + booking.paymentId,
            object: 'charge',
            payment_intent: booking.stripePaymentIntentId,
            refunds: {
              data: [
                {
                  id: refund.stripeRefundId,
                  amount: refund.amount,
                  currency: 'usd',
                  status: 'succeeded',
                },
              ],
            },
          },
        },
      });
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', valid ? secret : randomUUID())
        .update(`${timestamp}.${body}`)
        .digest('hex');
      const result = await request.post(api + '/api/payments/webhook', {
        data: body,
        headers: {
          'content-type': 'application/json',
          'stripe-signature': `t=${timestamp},v1=${signature}`,
        },
      });
      expect(result.status()).toBe(valid ? 200 : 400);
    };
    const event = 'evt_' + randomUUID();
    await deliver(first, event, false);
    expect(await credits(db, booking)).toEqual([]);
    expect(await db.paymentEvent.count({ where: { stripeEventId: event } })).toBe(0);
    await deliver(first, event);
    await deliver(first, event);
    await expectStatus(page, booking, 'CANCELLED_PENDING_REFUND', 'REFUND_PENDING');
    expect(
      await db.paymentEvent.count({
        where: { paymentId: booking.paymentId, stripeEventId: event },
      }),
    ).toBe(1);
    expect(await credits(db, booking)).toEqual([
      { amount: 6000, currency: 'USD', refundTransactionId: first.id },
    ]);
    await deliver(second, 'evt_' + randomUUID());
    await expectStatus(page, booking, 'CANCELLED_AND_REFUNDED', 'SUCCEEDED');
    const row = await settlement(db, booking);
    expect(row.refunds.map((refund) => refund.status)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    expect((await credits(db, booking)).map((entry) => entry.amount).sort()).toEqual([4000, 6000]);
  });
}
