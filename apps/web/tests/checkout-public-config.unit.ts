import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, test } from 'node:test';

const localRequire = createRequire(import.meta.url);
const marker = localRequire.resolve('server-only');
const originalMarker = localRequire.cache[marker];
const originalEnv = process.env;
let config: typeof import('../lib/server/checkout-public-config');

before(async () => {
  localRequire.cache[marker] = { exports: {} } as NodeModule;
  config = await import('../lib/server/checkout-public-config');
});

afterEach(() => {
  process.env = originalEnv;
});

after(() => {
  if (originalMarker) localRequire.cache[marker] = originalMarker;
  else delete localRequire.cache[marker];
});

test('each checkout reads only the current public API origin and Stripe test key', () => {
  for (const port of [3131, 4141]) {
    process.env = {
      ...originalEnv,
      API_URL: 'http://internal.invalid',
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${port}/`,
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: `pk_test_sim_${port}`,
    };
    assert.equal(config.checkoutApiOrigin(), `http://127.0.0.1:${port}`);
    assert.equal(config.checkoutStripeKey(), `pk_test_sim_${port}`);
  }
});

test('an absent public setting never falls back to private server configuration', () => {
  process.env = { ...originalEnv, API_URL: 'http://internal.invalid' };
  delete process.env.NEXT_PUBLIC_API_URL;
  delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  assert.equal(config.checkoutApiOrigin(), 'http://localhost:3001');
  assert.equal(config.checkoutStripeKey(), undefined);
  for (const key of ['pk_live_example', 'sk_test_example', 'invalid']) {
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = key;
    assert.equal(config.checkoutStripeKey(), undefined);
  }
});

test('invalid public origins are rejected without echoing their contents', () => {
  process.env = { ...originalEnv };
  for (const value of [
    'not a URL',
    'ftp://example.invalid',
    'https://user@example.invalid',
    'https://example.invalid/private',
    'https://example.invalid/?token=value',
    'https://example.invalid/#fragment',
  ]) {
    process.env.NEXT_PUBLIC_API_URL = value;
    assert.throws(config.checkoutApiOrigin, {
      message: 'NEXT_PUBLIC_API_URL must be an HTTP(S) origin.',
    });
  }
});
