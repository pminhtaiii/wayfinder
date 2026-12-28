import { openAuthenticatedSearch } from './chat-session';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { qualityDatabase, registerTraveler } from './traveler';

const web = 'http://localhost:3000';
const checkout = web + '/checkout/passengers';
const headers = { Origin: web };

async function checkoutPost(page: Page, operation: 'intents' | 'readiness', data: unknown) {
  return page.evaluate(
    async ({ operation, data }) => {
      const response = await fetch('/api/checkout/handoff/' + operation, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      return { status: response.status, body: await response.json() };
    },
    { operation, data },
  );
}

async function chat(page: Page, message: string) {
  const input = page.getByPlaceholder('Type a message...');
  await expect(input).toBeEditable();
  await expect(input).toHaveAttribute('aria-busy', 'false');
  await input.fill(message);
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url() === 'http://127.0.0.1:3002/chat/stream' &&
        res.request().method() === 'POST' &&
        res.request().postDataJSON().message === message,
    ),
    input.press('Enter'),
  ]);
  expect(response.status()).toBe(200);
  expect(await response.finished()).toBeNull();
  await expect(input).toHaveAttribute('aria-busy', 'false');
}

async function cookie(context: BrowserContext) {
  return (await context.cookies()).find((entry) => entry.name === 'chat_handoff_token');
}

async function assertPrivate(page: Page, token: string) {
  // Compare in the browser so a failing assertion never prints the secret.
  const exposed = await page.evaluate((credential) => {
    return [
      location.href,
      document.documentElement.outerHTML,
      document.cookie,
      JSON.stringify(localStorage),
      JSON.stringify(sessionStorage),
    ].some((surface) => surface.includes(credential));
  }, token);
  expect(exposed).toBe(false);
}

if (process.env.QUALITY_032 === 'true' && process.env.QUALITY_LANE === 'replay') {
  test('a reloaded handoff refuses another account and the losing checkout can restart', async ({
    page,
    browser,
    request,
  }) => {
    const db = qualityDatabase();
    const stranger = await browser.newContext();
    let competitor: BrowserContext | undefined;
    try {
      const email = await registerTraveler(page.request);
      const otherEmail = await registerTraveler(stranger.request);
      const owner = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
      const other = await db.user.findUniqueOrThrow({
        where: { email: otherEmail },
        select: { id: true },
      });
      expect(owner.id !== other.id).toBe(true);

      // The chat input becomes editable before the session provider has loaded the bearer.
      await page.goto(web + '/');
      await expect(page).toHaveURL(web + '/dashboard');
      await openAuthenticatedSearch(page, web, email);
      const date = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
      await chat(page, `Find one domestic flight from SGN to HAN on ${date} for one adult.`);
      await chat(page, 'I explicitly select flight 1 and want to continue to checkout.');
      await page.getByRole('button', { name: 'Continue to Checkout' }).click();
      await expect(page).toHaveURL(checkout);
      const handoff = await cookie(page.context());
      if (!handoff?.httpOnly || !handoff.secure || !handoff.value)
        throw Error('Missing protected handoff');
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Passenger Details' })).toBeVisible();
      await assertPrivate(page, handoff.value);

      const refused = await stranger.request.post(web + '/checkout/handoff', {
        headers,
        form: { handoffToken: handoff.value },
        maxRedirects: 0,
      });
      expect(refused.status()).toBe(404);
      expect((await refused.text()) === 'Handoff unavailable').toBe(true);
      expect((await cookie(stranger)) === undefined).toBe(true);
      expect(await db.chatHandoff.count({ where: { userId: owner.id, consumedAt: null } })).toBe(1);

      // Clone only in memory. Each browser retains its own cookie while the winner clears its copy.
      competitor = await browser.newContext({ storageState: await page.context().storageState() });
      const second = await competitor.newPage();
      await second.goto(checkout);
      await expect(second.getByRole('heading', { name: 'Passenger Details' })).toBeVisible();
      const passenger = {
        offerPassengerId: 'pas_001',
        source: {
          type: 'inline',
          givenName: 'Replay',
          familyName: 'Traveler',
          dateOfBirth: '1990-01-01',
          gender: 'male',
          nationality: 'US',
          title: 'Mr',
          email,
          phoneCountryCode: '+1',
          phoneNumber: '5551234567',
        },
      };
      const ready = await checkoutPost(page, 'readiness', {
        passengers: [{ ...passenger, passengerType: 'ADULT' }],
      });
      expect(ready.status).toBe(200);
      expect(ready.body).toMatchObject({ ready: true, scope: 'DOMESTIC' });
      const submit = (tab: Page) =>
        checkoutPost(tab, 'intents', {
          readinessScope: 'DOMESTIC',
          passengers: [{ ...passenger, type: 'ADULT' }],
        });
      const attempts = await Promise.all([submit(page), submit(second)]);
      expect(attempts.map((res) => res.status).sort()).toEqual([201, 409]);
      const winner = attempts[0].status === 201 ? 0 : 1;
      const loser = [page, second][1 - winner];
      const { intentId } = attempts[winner].body;
      expect(typeof intentId).toBe('string');
      expect((await cookie([page, second][winner].context())) === undefined).toBe(true);
      // The winning response must commit consumption before the losing tab can retry.
      const reusable = await db.chatHandoff.count({
        where: { userId: owner.id, consumedAt: null },
      });
      expect(reusable).toBe(0);
      expect((await submit(loser)).status).toBe(409);
      await loser.reload();
      await expect(loser.getByRole('main').getByRole('alert')).toContainText(
        'restart checkout from the chat assistant',
      );
      await assertPrivate(loser, handoff.value);

      const users = [owner.id, other.id];
      const intents = await db.bookingIntent.findMany({
        where: { userId: { in: users } },
        select: { id: true, userId: true },
      });
      expect(intents).toEqual([{ id: intentId, userId: owner.id }]);
      const rows = await db.chatHandoff.findMany({
        where: { userId: { in: users } },
        select: { userId: true, consumedAt: true, consumedByBookingIntentId: true },
      });
      expect(rows).toEqual([
        { userId: owner.id, consumedAt: expect.any(Date), consumedByBookingIntentId: intentId },
      ]);
      expect(await db.payment.count({ where: { bookingIntent: { userId: { in: users } } } })).toBe(
        0,
      );
      expect(await db.booking.count({ where: { userId: { in: users } } })).toBe(0);
      const ledger = await request.get('http://127.0.0.1:3001/test/t093/evidence');
      expect(ledger.ok()).toBe(true);
      expect(await ledger.json()).toMatchObject({
        supplierCalls: 2,
        paymentCalls: 0,
        bookingIntentCount: 1,
        consumedHandoffCount: 1,
      });
    } finally {
      await Promise.all([competitor?.close(), stranger.close(), db.$disconnect()]);
    }
  });
}
