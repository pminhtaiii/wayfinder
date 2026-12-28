import { qualityDatabase, registerTraveler } from './traveler';
import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import type { PrismaClient } from '@prisma/client';

const api = 'http://127.0.0.1:3001';
const intents = api + '/api/bookings/intents';
const web = 'http://localhost:3000';

async function offerMode(request: APIRequestContext, mode: 'normal' | 'expired' | 'changed') {
  const result = await request.post(api + '/test/quality/mode', { data: { mode } });
  expect(result.ok()).toBe(true);
}

async function evidence(request: APIRequestContext) {
  const result = await request.get(api + '/test/quality/evidence');
  expect(result.ok()).toBe(true);
  const data: unknown = await result.json();
  if (
    !data ||
    typeof data !== 'object' ||
    !('orders' in data && typeof data.orders === 'number') ||
    !('payments' in data && typeof data.payments === 'number') ||
    !('lookups' in data && typeof data.lookups === 'number') ||
    !('searches' in data && typeof data.searches === 'number')
  ) {
    throw Error('Missing provider counters');
  }
  return {
    orders: data.orders,
    payments: data.payments,
    searches: data.searches,
    lookups: data.lookups,
  };
}

type Search = { db: PrismaClient; userId: string; offerId: string; email: string };

const test = base.extend<{ search: Search }>({
  search: async ({ page, request }, provide) => {
    const db = qualityDatabase();
    try {
      await offerMode(request, 'normal');
      const before = await evidence(request);
      const email = await registerTraveler(page.request);
      const { id: userId } = await db.user.findUniqueOrThrow({
        where: { email },
        select: { id: true },
      });

      await page.goto(web + '/search');
      // The open chat overlaps Search Flights at the desktop Chrome viewport.
      await page.getByRole('button', { name: 'Minimize agent chat' }).click();
      await expect(page.getByRole('button', { name: 'Expand agent chat' })).toBeVisible();
      await page.getByLabel('Origin (IATA)').fill('SGN');
      await page.getByLabel('Destination (IATA)').fill('HAN');
      const date = new Date();
      date.setUTCDate(date.getUTCDate() + 90);
      await page.getByLabel('Departure Date').fill(date.toISOString().slice(0, 10));
      await page.getByRole('button', { name: 'Search Flights' }).click();
      await expect(page.getByText('125 USD', { exact: true })).toBeVisible();
      const offerId = await page
        .getByRole('button', { name: /^Select flight/ })
        .getAttribute('data-offer-id');
      if (!offerId) throw Error('Missing local offer ID');
      await provide({ db, userId, offerId, email });

      // Searches can legitimately hit the isolated Redis cache. Selection must still
      // cross the supplier boundary, including when the offer has expired.
      const after = await evidence(request);
      expect(after.searches).toBeGreaterThan(0);
      expect(after.lookups).toBeGreaterThan(before.lookups);
      expect(after.orders - before.orders).toBe(0);
      expect(after.payments - before.payments).toBe(0);
      expect(await db.payment.count({ where: { bookingIntent: { userId } } })).toBe(0);
      expect(await db.booking.count({ where: { userId } })).toBe(0);
    } finally {
      await db.$disconnect();
      await offerMode(request, 'normal');
    }
  },
});

async function enterPassenger(page: Page, search: Search) {
  await page.getByRole('button', { name: /^Select flight/ }).click();
  await expect(page).toHaveURL(web + '/checkout/passengers?offerId=' + search.offerId);
  await expect(page.getByRole('heading', { name: 'Passenger 1 (ADULT)' })).toBeVisible();
  await expect(page.getByText(/Price:\s*125 USD/)).toBeVisible();
  await page.getByLabel('Given Name *').fill('Taylor');
  await page.getByLabel('Family Name *').fill('Tester');
  await page.getByLabel('Date of Birth *').fill('1990-01-01');
  await page.getByLabel('Nationality').fill('VN');
  await page.getByLabel('Email *').fill(search.email);
  await page.getByLabel('Phone Country Code *').fill('+84');
  await page.getByLabel('Phone Number *').fill('901234567');
}

async function submit(page: Page) {
  const response = (path: string) =>
    page.waitForResponse((res) => res.request().method() === 'POST' && res.url() === path);
  const [ready, created] = await Promise.all([
    response(intents + '/readiness'),
    response(intents),
    page.getByRole('button', { name: 'Continue to Ancillaries' }).click(),
  ]);
  expect(ready.status()).toBe(200);
  return created;
}

async function verifyIntent(page: Page, { db, userId, offerId }: Search, amount: number) {
  const heading = page.getByRole('heading', { name: 'Your flight extras' });
  await expect(heading).toBeVisible();
  await page.reload();
  await expect(heading).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Estimated total' })).toContainText(
    '$' + amount.toFixed(2),
  );
  const rows = await db.bookingIntent.findMany({
    where: { userId },
    select: {
      id: true,
      flightOfferId: true,
      supplierOfferId: true,
      currency: true,
      originalPrice: true,
      confirmedPrice: true,
      priceChanged: true,
      adults: true,
      children: true,
      infants: true,
      flightOffer: { select: { supplierOfferId: true } },
      passengers: { select: { type: true } },
    },
  });
  expect(rows).toHaveLength(1);
  const intent = rows[0];
  await expect(page).toHaveURL(web + '/checkout/' + intent.id + '/ancillaries');
  expect(intent.flightOfferId).toBe(offerId);
  expect(intent.supplierOfferId === intent.flightOffer?.supplierOfferId).toBe(true);
  expect(intent.originalPrice.toFixed(2)).toBe('125.00');
  expect(intent.confirmedPrice.toFixed(2)).toBe(amount.toFixed(2));
  expect(intent.currency).toBe('USD');
  expect(intent.priceChanged).toBe(amount !== 125);
  expect([intent.adults, intent.children, intent.infants]).toEqual([1, 0, 0]);
  expect(intent.passengers).toEqual([{ type: 'ADULT' }]);
}

if (process.env.QUALITY_032 === 'true' && process.env.QUALITY_LANE === 'booking') {
  test('the selected fare and single passenger survive checkout reload for the signed-in owner', async ({
    page,
    search,
  }) => {
    await enterPassenger(page, search);
    expect((await submit(page)).status()).toBe(201);
    await verifyIntent(page, search, 125);
  });

  test('a client-supplied total is rejected before intent creation', async ({ page, search }) => {
    await enterPassenger(page, search);
    // Mutate only the outbound request. The browser receives Nest's real response.
    let altered = false;
    await page.route(intents, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body: unknown = route.request().postDataJSON();
      if (!body || typeof body !== 'object') throw Error('Missing intent payload');
      altered = true;
      await route.continue({ postData: JSON.stringify({ ...body, confirmedPrice: 1 }) });
    });
    const response = await submit(page);
    expect(altered).toBe(true);
    expect(response.status()).toBe(400);
    await expect(page.getByRole('alert').filter({ hasText: 'Submission Error' })).toBeVisible();
    expect(await search.db.bookingIntent.count({ where: { userId: search.userId } })).toBe(0);
  });

  test('an increase after passenger entry requires renewed consent before checkout advances', async ({
    page,
    request,
    search,
  }) => {
    await enterPassenger(page, search);
    await offerMode(request, 'changed');
    const before = await evidence(request);
    const response = await submit(page);
    expect((await evidence(request)).lookups).toBeGreaterThan(before.lookups);
    expect([201, 409]).toContain(response.status());
    expect(
      await search.db.bookingIntent.count({
        where: { userId: search.userId, confirmedPrice: { not: 150 } },
      }),
    ).toBe(0);
    const accept = page.getByRole('button', { name: /(?:accept|confirm).*(?:price|fare)/i });
    const extras = page.getByRole('heading', { name: 'Your flight extras' });
    await expect(accept.or(extras).first()).toBeVisible();
    expect(
      await extras.isVisible(),
      'checkout advanced without consent to the increased fare',
    ).toBe(false);
    await expect(page.getByText(/150(?:\.00)? USD|\$150\.00/).first()).toBeVisible();
    await accept.click();
    await verifyIntent(page, search, 150);
  });

  test('an expired selection sends the owner back to search without an intent', async ({
    page,
    request,
    search,
  }) => {
    await offerMode(request, 'expired');
    await page.getByRole('button', { name: /^Select flight/ }).click();
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: 'This flight offer has expired. Please search again.' }),
    ).toBeVisible();
    await expect(page).toHaveURL(web + '/search');
    await expect(page.getByRole('button', { name: 'Search Flights' })).toBeEnabled();
    expect(await search.db.flightOffer.count({ where: { id: search.offerId } })).toBe(0);
    expect(await search.db.bookingIntent.count({ where: { userId: search.userId } })).toBe(0);
  });
}
