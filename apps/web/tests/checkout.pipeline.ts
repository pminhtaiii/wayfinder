import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';

const fixture = 'http://127.0.0.1:3411';

test.beforeEach(async ({ request }) => {
  const reset = await request.post(fixture + '/reset');
  expect(reset.status()).toBe(204);
});

test('handoff stays server-side until a validated intent succeeds exactly once', async ({
  page,
}) => {
  const token = 'chk_handoff_v1_' + randomBytes(32).toString('base64url');
  const cookie = async () =>
    (await page.context().cookies()).find((entry) => entry.name === 'chat_handoff_token');
  const observations = async () => {
    const result = await page.request.get(fixture + '/observations');
    expect(result.ok()).toBe(true);
    const body: unknown = await result.json();
    return body;
  };
  expect(await observations()).toEqual({ calls: [], outstanding: 0 });
  const submit = (path: string, body: unknown) =>
    page.evaluate(
      async ({ path, body }) => {
        const response = await fetch('/api/checkout/handoff/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return {
          status: response.status,
          cache: response.headers.get('cache-control'),
          body: await response.text(),
        };
      },
      { path, body },
    );

  // Use the actual NextAuth callback and browser cookie jar. Only the upstream
  // login response is supplied by the local fixture.
  const csrfPage = await page.goto('/api/auth/csrf');
  if (!csrfPage) throw new Error('Missing CSRF response');
  const csrf: unknown = await csrfPage.json();
  if (
    !csrf ||
    typeof csrf !== 'object' ||
    !('csrfToken' in csrf) ||
    typeof csrf.csrfToken !== 'string'
  ) {
    throw new Error('Expected a NextAuth CSRF token');
  }
  const login = await page.request.post('/api/auth/callback/credentials', {
    form: {
      csrfToken: csrf.csrfToken,
      email: 'traveler@example.test',
      password: 'fixture',
      json: 'true',
    },
  });
  expect(login.ok()).toBe(true);
  const bootstrap = page.waitForResponse((response) =>
    response.url().endsWith('/checkout/handoff'),
  );
  await page.evaluate(async (handoffToken) => {
    await fetch('/checkout/handoff', {
      method: 'POST',
      body: new URLSearchParams({ handoffToken }),
      redirect: 'manual',
    });
  }, token);
  const redirect = await bootstrap;
  expect(redirect.status()).toBe(303);
  expect(redirect.headers().location).toBe('http://127.0.0.1:3410/checkout/passengers');
  expect(await cookie()).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    value: token,
  });
  expect(await page.evaluate(() => document.cookie)).not.toContain(token);

  const source = {
    type: 'traveler_profile',
    travelerProfileId: '11111111-1111-4111-8111-111111111111',
    expectedProfileRevision: 3,
  };
  const passenger = { offerPassengerId: 'pas_001', source };
  const intent = { readinessScope: 'DOMESTIC', passengers: [{ ...passenger, type: 'ADULT' }] };
  const injected = await submit('intents', {
    ...intent,
    passengers: [{ ...intent.passengers[0], source: { ...source, supplierOfferId: 'injected' } }],
  });
  expect(injected.status).toBe(400);
  expect(injected.cache).toContain('no-store');
  const resolvePath = '/api/bookings/handoffs/resolve';
  expect(await observations()).toEqual({ calls: [resolvePath], outstanding: 1 });
  expect(JSON.parse(injected.body)).toEqual({ error: 'Invalid checkout request' });

  const readiness = await submit('readiness', {
    passengers: [{ ...passenger, passengerType: 'ADULT' }],
  });
  expect(readiness.status).toBe(200);
  expect(JSON.parse(readiness.body)).toEqual({ scope: 'DOMESTIC' });
  expect((await cookie())?.value).toBe(token);
  // A real DTO validation failure reaches Nest but cannot consume the handoff.
  expect((await submit('intents', { ...intent, passengers: [] })).status).toBe(400);
  expect((await cookie())?.value).toBe(token);
  const created = await submit('intents', intent);
  expect(created.status).toBe(201);
  expect(JSON.parse(created.body)).toEqual({ intentId: 'fixture-intent' });
  expect(await cookie()).toBeUndefined();
  expect((await submit('intents', intent)).status).toBe(401);
  const intents = '/api/bookings/intents';
  expect(await observations()).toEqual({
    calls: [resolvePath, intents + '/readiness', intents, intents],
    outstanding: 0,
  });
});
