import { expect, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import type { FulfillmentHarnessDriverServer } from '../../../api/test/fulfillment-harness/bootstrap';
import type { RunAllocation } from '../../../api/test/fulfillment-harness/driver';
import { createFulfillmentHarnessServer } from '../../../api/test/fulfillment-harness/server';
import { installFulfillmentStripeClient } from './fulfillment-stripe-client';

const passenger = { givenName: 'Taylor', familyName: 'Tester' };
const departure = () => new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);

// The allocated schema has migrations and an account, but no airport catalog.
// Static airport reference data is the only fixture write in this journey.
export async function airports(db: PrismaClient): Promise<void> {
  await db.airport.createMany({
    data: [
      {
        iataCode: 'SFO',
        name: 'San Francisco International',
        city: 'San Francisco',
        country: 'US',
        type: 'LARGE_AIRPORT',
        latitude: 37.62,
        longitude: -122.38,
        timezone: 'America/Los_Angeles',
      },
      {
        iataCode: 'JFK',
        name: 'John F Kennedy International',
        city: 'New York',
        country: 'US',
        type: 'LARGE_AIRPORT',
        latitude: 40.64,
        longitude: -73.78,
        timezone: 'America/New_York',
      },
    ],
    skipDuplicates: true,
  });
}

export async function checkout(page: Page, run: RunAllocation, db: PrismaClient) {
  const web = run.frontendUrl;
  const date = departure();
  const allowed = new Set([run.frontendUrl, run.apiUrl, run.providerUrls.stripe]);
  await page.route('**/*', (route) =>
    allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
  );
  // Verify the credentials provider before starting the browser sign-in.
  const providers = await page.request.get(web + '/api/auth/providers', {
    timeout: 180000,
    maxRedirects: 0,
  });
  expect(providers.status()).toBe(200);
  expect(await providers.json()).toHaveProperty('credentials');
  await page.goto(web + '/login');
  await page.getByLabel('Email address', { exact: true }).fill(run.customer.email);
  await page.getByLabel('Password', { exact: true }).fill(run.customer.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(web + '/dashboard', { timeout: 60000 });
  await page.goto(web + '/search');
  await page.getByRole('button', { name: 'Minimize agent chat' }).click();
  await page.getByLabel('Origin (IATA)').fill('SFO');
  await page.getByLabel('Destination (IATA)').fill('JFK');
  await page.getByLabel('Departure Date').fill(date);
  await page.getByRole('button', { name: 'Search Flights' }).click();
  const select = page.getByRole('button', { name: /^Select flight/ });
  const offerId = await select.getAttribute('data-offer-id');
  if (!offerId) throw Error('Search did not return a selectable offer');
  await select.click();
  await expect(page).toHaveURL(web + '/checkout/passengers?offerId=' + offerId, { timeout: 60000 });
  const submit = page.getByRole('button', { name: 'Continue to Ancillaries' });
  await expect(submit).toBeEnabled({ timeout: 60000 });
  await page.getByLabel('Given Name *').fill(passenger.givenName);
  await page.getByLabel('Family Name *').fill(passenger.familyName);
  await page.getByLabel('Date of Birth *').fill('1990-01-01');
  await page.getByLabel('Nationality').fill('US');
  await page.getByLabel('Email *').fill(run.customer.email);
  await page.getByLabel('Phone Country Code *').fill('+1');
  await page.getByLabel('Phone Number *').fill('4155550123');
  const [readiness] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === run.apiUrl + '/api/bookings/intents/readiness',
      { timeout: 60000 },
    ),
    submit.click(),
  ]);
  expect(readiness.status(), 'Passenger readiness endpoint').toBe(200);
  expect(await readiness.json()).toHaveProperty('ready', true);
  await expect(page.getByRole('heading', { name: 'Your flight extras' })).toBeVisible({
    timeout: 60000,
  });
  const intents = await db.bookingIntent.findMany({
    where: { userId: run.customer.id },
    select: {
      id: true,
      flightOfferId: true,
      origin: true,
      destination: true,
      departureDate: true,
      currency: true,
      confirmedPrice: true,
      passengers: { select: { id: true, type: true, givenName: true, familyName: true } },
    },
  });
  expect(intents).toHaveLength(1);
  const intent = intents[0];
  expect(intent).toMatchObject({
    flightOfferId: offerId,
    origin: 'SFO',
    destination: 'JFK',
    currency: 'EUR',
  });
  expect(intent.departureDate.toISOString().slice(0, 10)).toBe(date);
  expect(intent.passengers).toHaveLength(1);
  expect(intent.passengers[0]).toMatchObject({ ...passenger, type: 'ADULT' });
  const path = web + '/checkout/' + intent.id;
  await expect(page).toHaveURL(path + '/ancillaries');
  await page.getByRole('button', { name: 'Baggage', exact: true }).click();
  await expect(page).toHaveURL(path + '/ancillaries?service=baggage', { timeout: 60000 });
  const quantity = page.getByRole('article').getByRole('combobox');
  await expect(quantity, 'The selected offer must include a baggage allowance option').toBeVisible({
    timeout: 30000,
  });
  await quantity.selectOption('1');
  await expect(quantity).toHaveValue('1');
  // A full checkout navigation can remount the chat over the estimate panel.
  const minimize = page.getByRole('button', { name: 'Minimize agent chat' });
  if (await minimize.isVisible()) await minimize.click();
  await expect(page.getByRole('button', { name: 'Expand agent chat' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue to review' }).click({ timeout: 30000 });
  await expect(page).toHaveURL(path + '/review', { timeout: 60000 });
  const selection = await db.ancillarySelection.findFirstOrThrow({
    where: { bookingIntentId: intent.id },
    orderBy: { version: 'desc' },
    select: {
      id: true,
      version: true,
      total: true,
      baggageSelections: { select: { intentPassengerId: true, serviceId: true, quantity: true } },
    },
  });
  expect(selection.baggageSelections).toEqual([
    { intentPassengerId: intent.passengers[0].id, serviceId: 'svc_bag_1', quantity: 1 },
  ]);
  const total = intent.confirmedPrice.add(selection.total);
  await installFulfillmentStripeClient(
    page,
    run.providerUrls.stripe,
    run.applicationCredentials.stripePublishableKey,
  );
  await page.getByRole('link', { name: 'Proceed to Payment' }).click();
  await expect(page).toHaveURL(path + '/payment', { timeout: 60000 });
  await expect(page.getByRole('main')).toContainText(total.toFixed(2) + ' ' + intent.currency, {
    timeout: 30000,
  });
  const pay = page.getByRole('button', { name: 'Pay now' });
  await expect(pay).toBeEnabled({ timeout: 30000 });
  return { pay, intent, selection, amount: total.mul(100).toNumber() };
}

export async function customerJourney(
  page: Page,
  owner: FulfillmentHarnessDriverServer,
  run: RunAllocation,
  declined: boolean,
): Promise<void> {
  const app = owner.applicationOptions(run.runId);
  const db = new PrismaClient({ datasources: { db: { url: app.databaseUrl } } });
  const server = createFulfillmentHarnessServer({
    application: app,
    driver: { runId: run.runId, loopbackOrigin: owner.origin, driverToken: run.driverToken },
  });
  const stripe = async () => {
    const ledger = await owner.driver.inspect(run.runId, 'STRIPE');
    if (ledger.provider !== 'STRIPE') throw Error('Missing Stripe ledger');
    return ledger;
  };
  const supplier = async () => {
    const ledger = await owner.driver.inspect(run.runId, 'DUFFEL');
    if (ledger.provider !== 'DUFFEL') throw Error('Missing supplier ledger');
    return ledger;
  };
  try {
    await airports(db);
    await server.start();
    await server.waitForHealthy(180000);
    const { pay, intent, selection, amount } = await checkout(page, run, db);
    const journal = () =>
      db.providerOperation.findMany({
        where: {
          workflow: { bookingIntentId: intent.id },
          purpose: { in: ['PAYMENT_INTENT_CREATE', 'ORDER_CREATE', 'CAPTURE'] },
        },
        select: {
          purpose: true,
          providerObjectId: true,
          paymentId: true,
          status: true,
          attempts: { where: { kind: 'DISPATCH' }, select: { normalizedOutcome: true } },
        },
      });
    expect((await stripe()).paymentIntents).toHaveLength(0);
    expect((await supplier()).orders).toHaveLength(0);
    await owner.driver.selectFault(run.runId, {
      bookingIntentId: intent.id,
      ...(declined
        ? { provider: 'STRIPE', purpose: 'AUTHORIZATION', outcome: 'DEFINITIVE_REJECTION' }
        : { provider: 'DUFFEL', purpose: 'ORDER_CREATE', outcome: 'HELD_LATE_RESPONSE' }),
    });
    const status = page.getByRole('region', { name: 'Card payment' }).getByRole('status');
    if (declined) {
      await pay.click();
      await expect(status).toHaveText('Payment was unsuccessful. Please review your booking.', {
        timeout: 60000,
      });
      const ledger = await stripe();
      expect(ledger.paymentIntents).toHaveLength(1);
      expect(ledger.paymentIntents[0]).toMatchObject({
        amount,
        captureMethod: 'manual',
        status: 'requires_payment_method',
      });
      // The fresh traveler also has one idempotent Stripe customer creation.
      expect(ledger.sideEffectCount).toBe(2);
      expect(ledger.captureRequests).toBe(0);
      expect(await journal()).toMatchObject([
        {
          purpose: 'PAYMENT_INTENT_CREATE',
          status: 'CONFIRMED',
          providerObjectId: ledger.paymentIntents[0].id,
          attempts: [{ normalizedOutcome: 'CONFIRMED' }],
        },
      ]);
      expect((await supplier()).orders).toHaveLength(0);
      expect(await db.booking.count({ where: { bookingIntentId: intent.id } })).toBe(0);
      expect(
        await db.payment.count({ where: { bookingIntentId: intent.id, status: 'SUCCEEDED' } }),
      ).toBe(0);
      return;
    }

    // Pause the browser's actual authorization request before it reaches Stripe.
    // Never fetch a copy of the request or inspect its credentials.
    const confirmUrl = run.providerUrls.stripe + '/v1/payment_intents/confirm';
    let authorizationPosts = 0;
    let releaseAuthorization!: () => void;
    const authorizationGate = new Promise<void>((resolve) => {
      releaseAuthorization = resolve;
    });
    await page.route(confirmUrl, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      authorizationPosts++;
      await authorizationGate;
      await route.continue();
    });
    try {
      await pay.click();
      await expect.poll(() => authorizationPosts, { timeout: 90000 }).toBe(1);
      await expect(status).toHaveText(
        'Waiting for payment and booking confirmation. Please do not pay again.',
      );
      const beforeAuthorization = await stripe();
      expect(beforeAuthorization.paymentIntents).toHaveLength(1);
      expect(beforeAuthorization.paymentIntents[0].status).toBe('requires_payment_method');
      expect(beforeAuthorization.captureRequests).toBe(0);
      expect((await supplier()).orders).toHaveLength(0);
      expect((await journal()).map((item) => item.purpose)).toEqual(['PAYMENT_INTENT_CREATE']);
    } finally {
      releaseAuthorization();
    }

    // Hold the real supplier HTTP response after dispatch. No capture may
    // occur based on the authorization alone, even across a browser reload.
    expect(amount, 'Agreed customer price in EUR cents').toBe(99900);
    await expect
      .poll(async () => (await supplier()).pendingResponseIds.length, { timeout: 90000 })
      .toBe(1);
    const waiting = await supplier();
    expect(waiting.orders).toHaveLength(1);
    expect(waiting.orders[0]).toMatchObject({
      balanceAmount: '987.65',
      balanceCurrency: 'EUR',
      serviceIds: ['svc_bag_1'],
      status: 'ACTIVE',
    });
    const authorized = await stripe();
    expect(authorized.paymentIntents).toHaveLength(1);
    expect(authorized.paymentIntents[0]).toMatchObject({
      amount,
      captureMethod: 'manual',
      status: 'requires_capture',
    });
    expect(authorized.paymentIntents[0].currency.toUpperCase()).toBe(intent.currency);
    expect(authorized.sideEffectCount).toBe(3);
    expect(authorized.captureRequests).toBe(0);
    expect((await journal()).map((item) => item.purpose).sort()).toEqual([
      'ORDER_CREATE',
      'PAYMENT_INTENT_CREATE',
    ]);
    await expect(status).toContainText('Waiting for payment and booking confirmation');
    await page.reload();
    await expect(status).toContainText('Waiting for payment and booking confirmation', {
      timeout: 30000,
    });
    expect((await stripe()).paymentIntents[0].status).toBe('requires_capture');
    await owner.driver.releaseResponse(run.runId, waiting.pendingResponseIds[0]);
    await expect(status).toHaveText('Booking confirmed. Payment received.', { timeout: 90000 });
    await page.reload();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Booking confirmed.', {
      timeout: 30000,
    });
    const captured = await stripe();
    expect(captured.paymentIntents).toEqual([
      { ...authorized.paymentIntents[0], status: 'succeeded' },
    ]);
    expect(captured.sideEffectCount).toBe(4);
    expect(captured.captureRequests).toBe(1);
    expect(authorizationPosts).toBe(1);
    expect(captured.refunds).toHaveLength(0);
    expect((await supplier()).orders).toEqual(waiting.orders);
    const payments = await db.payment.findMany({
      where: { bookingIntentId: intent.id },
      select: {
        id: true,
        status: true,
        amount: true,
        currency: true,
        stripePaymentIntentId: true,
        ancillarySelectionId: true,
        ancillarySelectionVersion: true,
      },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      status: 'SUCCEEDED',
      amount,
      stripePaymentIntentId: captured.paymentIntents[0].id,
      ancillarySelectionId: selection.id,
      ancillarySelectionVersion: selection.version,
    });
    expect(payments[0].currency.toUpperCase()).toBe(intent.currency);
    const operations = await journal();
    expect(operations).toHaveLength(3);
    for (const [purpose, providerObjectId] of [
      ['PAYMENT_INTENT_CREATE', captured.paymentIntents[0].id],
      ['ORDER_CREATE', waiting.orders[0].id],
      ['CAPTURE', captured.paymentIntents[0].id],
    ]) {
      expect(operations).toContainEqual({
        purpose,
        providerObjectId,
        paymentId: payments[0].id,
        status: 'CONFIRMED',
        attempts: [{ normalizedOutcome: 'CONFIRMED' }],
      });
    }
    const booking = await db.booking.findUniqueOrThrow({
      where: { bookingIntentId: intent.id },
      select: { status: true, userId: true, paymentId: true, supplierOrderId: true },
    });
    expect(booking).toEqual({
      status: 'CONFIRMED',
      userId: run.customer.id,
      paymentId: payments[0].id,
      supplierOrderId: waiting.orders[0].id,
    });
  } finally {
    try {
      await server.stop();
    } finally {
      await db.$disconnect();
    }
  }
}
