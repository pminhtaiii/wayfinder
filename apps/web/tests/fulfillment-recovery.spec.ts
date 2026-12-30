import { expect, test, type TestInfo } from '@playwright/test';
import { customerJourney } from './fixtures/fulfillment-customer';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  startFulfillmentHarnessDriver,
  type FulfillmentHarnessDriverServer,
} from '../../api/test/fulfillment-harness/bootstrap';
import type { RunAllocation } from '../../api/test/fulfillment-harness/driver';
import {
  createFulfillmentHarnessServer,
  spawnedChildProcessIds,
} from '../../api/test/fulfillment-harness/server';

function completed(info: TestInfo): void {
  info.annotations.push({ type: 'fulfillment-cleanup', description: 'complete' });
}

function scanBundle(directory: string): number {
  let files = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'fulfillment-harness') throw Error('Test driver shipped in build');
      files += scanBundle(file);
    } else if (/\.(?:[cm]?js|json)$/.test(entry.name)) {
      const code = readFileSync(file, 'utf8');
      if (
        /startFulfillmentHarnessDriver|FULFILLMENT_HARNESS_ADMIN_DATABASE_URL|fulfillment-harness[/\\]|\/driver\/runs|driver_[0-9a-f]{64}/.test(
          code,
        )
      ) {
        throw Error('Driver code, route or credential found in production artifacts');
      }
      files++;
    }
  }
  return files;
}

// Run before the first Next development server starts in this serial lane.
test('[A18.production-exclusion] production artifacts exclude harness code, routes and keys', async ({}, info) => {
  const api = resolve(__dirname, '../../api/dist');
  const next = resolve(__dirname, '../.next');
  for (const file of [
    join(api, 'main.js'),
    join(next, 'BUILD_ID'),
    join(next, 'server/app-paths-manifest.json'),
  ]) {
    expect(readFileSync(file).length).toBeGreaterThan(0);
  }
  for (const directory of [api, join(next, 'server'), join(next, 'static')]) {
    expect(scanBundle(directory)).toBeGreaterThan(0);
  }
  completed(info);
});

async function withCleanup(check: () => Promise<void>, cleanup: () => Promise<void>) {
  try {
    await check();
  } catch (failure) {
    try {
      await cleanup();
    } catch (cleanupFailure) {
      throw Object.defineProperty(
        new AggregateError([failure, cleanupFailure], 'Journey and cleanup failed'),
        'cause',
        { value: failure, writable: true, configurable: true },
      );
    }
    throw failure;
  }
  await cleanup();
}

async function withOwner(
  info: TestInfo,
  check: (owner: FulfillmentHarnessDriverServer) => Promise<void>,
): Promise<void> {
  const databaseUrl = process.env.FULFILLMENT_HARNESS_ADMIN_DATABASE_URL;
  if (
    !process.env.FULFILLMENT_ACCEPTANCE_RUN ||
    !databaseUrl ||
    databaseUrl !== process.env.DATABASE_URL ||
    !/^postgresql:\/\/postgres:[0-9a-f]{48}@127\.0\.0\.1:\d+\/fulfillment_recovery_test$/.test(
      databaseUrl,
    )
  ) {
    throw Error('Run the controlled fulfillment acceptance command with owned storage');
  }
  const owner = await startFulfillmentHarnessDriver({ databaseUrl, bindAddress: '127.0.0.1' });
  // The owner also reclaims partial allocations and rejects leaked resources.
  await withCleanup(() => check(owner), () => owner.close());
  completed(info);
}

function allocate(
  owner: FulfillmentHarnessDriverServer,
  scenario = 'a18-isolation',
): Promise<RunAllocation> {
  return owner.driver.allocate({
    scenario,
    seed: randomUUID(),
    startTime: new Date().toISOString(),
  });
}

async function teardown(owner: FulfillmentHarnessDriverServer, run: RunAllocation): Promise<void> {
  const app = owner.applicationOptions(run.runId);
  const cleanup = await owner.driver.teardown(run.runId);
  expect(cleanup).toMatchObject({
    runId: run.runId,
    droppedSchema: new URL(app.databaseUrl).searchParams.get('schema'),
    removedRedisPrefix: app.redisPrefix,
    leakedResourceCount: 0,
  });
}

test('[A18.isolation] another run and the application cannot inspect or control a ledger', async ({
  page,
}, info) => {
  await withOwner(info, async (owner) => {
    const one = await allocate(owner);
    const two = await allocate(owner);
    const endpoint = owner.origin + '/driver/runs/' + two.runId;
    const ledger = endpoint + '/ledger?provider=stripe';
    const headers = (token: string) => ({ Authorization: 'Bearer ' + token });
    expect((await page.goto(ledger))?.status()).toBe(401);
    for (const key of [
      two.applicationCredentials.stripeApiKey,
      two.applicationCredentials.supplierApiKey,
    ]) {
      expect((await fetch(ledger, { headers: headers(key) })).status).toBe(401);
    }
    expect((await fetch(ledger, { headers: headers(one.driverToken) })).status).toBe(404);
    expect(
      (await fetch(endpoint, { method: 'DELETE', headers: headers(one.driverToken) })).status,
    ).toBe(404);
    const allowed = await fetch(ledger, { headers: headers(two.driverToken) });
    expect(allowed.status).toBe(200);
    const payload = await allowed.text();
    expect(JSON.parse(payload)).toMatchObject({ provider: 'STRIPE', sideEffectCount: 0 });
    for (const secret of [
      two.driverToken,
      ...Object.values(two.applicationCredentials),
      two.customer.password,
    ]) {
      expect(payload.includes(secret)).toBe(false);
    }
    await teardown(owner, two);
    await teardown(owner, one);
  });
});

async function requireSimulator(origin: string, route: string): Promise<void> {
  const response = await fetch(new URL(route, origin), {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  await response.body?.cancel();
  if (response.status !== 401) throw Error('Expected a protected provider endpoint');
}

test('[A18.missing-services] mandatory health probes reject stopped applications and providers', async ({
  page,
}, info) => {
  test.setTimeout(300000);
  await withOwner(info, async (owner) => {
    const run = await allocate(owner);
    const app = owner.applicationOptions(run.runId);
    const before = spawnedChildProcessIds().sort();
    const server = createFulfillmentHarnessServer({
      application: app,
      driver: { runId: run.runId, loopbackOrigin: owner.origin, driverToken: run.driverToken },
    });
    const stripe = () => requireSimulator(run.providerUrls.stripe, '/v1/payment_intents/unknown');
    const supplier = () => requireSimulator(run.providerUrls.supplier, '/air/orders/unknown');
    try {
      await server.start();
      await server.waitForHealthy(180000);
      const health = await fetch(new URL('/health', app.apiUrl));
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        status: 'ok',
        dependencies: { database: 'up', redis: 'up' },
      });
      const frontend = await page.goto(app.frontendUrl + '/health/upstream');
      expect(frontend?.status()).toBe(200);
      expect(await frontend?.json()).toEqual({ status: 'ok', upstream: 'up' });
      await stripe();
      await supplier();
    } finally {
      await server.stop();
    }
    await expect(server.waitForHealthy(1000)).rejects.toThrow(/did not start|stopped/);
    expect(spawnedChildProcessIds().sort()).toEqual(before);
    await teardown(owner, run);
    await expect(stripe()).rejects.toThrow();
    await expect(supplier()).rejects.toThrow();
  });
});

for (const [variant, description] of [
  ['A01.confirmed', 'a held supplier response blocks capture until confirmation survives reload'],
  ['A21.declined', 'a declined authorization creates no order or capture'],
] as const) {
  test('[' + variant + '] ' + description, async ({ page }, info) => {
    test.setTimeout(600000);
    await withOwner(info, async (owner) => {
      const run = await allocate(owner, variant.replace('.', '-'));
      await withCleanup(
        () => customerJourney(page, owner, run, variant === 'A21.declined'),
        () => teardown(owner, run),
      );
    });
  });
}
