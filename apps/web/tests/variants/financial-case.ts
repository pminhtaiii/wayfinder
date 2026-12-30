import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { startFulfillmentHarnessDriver } from '../../../api/test/fulfillment-harness/bootstrap';
import type { FaultSelection } from '../../../api/test/fulfillment-harness/driver';
import { createFulfillmentHarnessServer } from '../../../api/test/fulfillment-harness/server';
import { airports, checkout } from '../fixtures/fulfillment-customer';

type Cleanup = () => Promise<void>;

async function prepare(page: Page, variant: string, cleanup: Cleanup[]) {
  const databaseUrl = process.env.FULFILLMENT_HARNESS_ADMIN_DATABASE_URL;
  if (
    !process.env.FULFILLMENT_ACCEPTANCE_RUN ||
    !databaseUrl ||
    databaseUrl !== process.env.DATABASE_URL ||
    !/^postgresql:\/\/postgres:[0-9a-f]{48}@127\.0\.0\.1:\d+\/fulfillment_recovery_test$/.test(
      databaseUrl,
    )
  ) {
    throw Error('Controlled fulfillment acceptance requires owned storage');
  }
  const owner = await startFulfillmentHarnessDriver({ databaseUrl, bindAddress: '127.0.0.1' });
  cleanup.push(() => owner.close());
  const run = await owner.driver.allocate({
    scenario: variant.replace('.', '-'),
    seed: randomUUID(),
    startTime: new Date().toISOString(),
  });
  const { runId } = run;
  const app = owner.applicationOptions(runId);
  cleanup.push(async () => {
    expect(await owner.driver.teardown(runId)).toMatchObject({
      runId,
      droppedSchema: new URL(app.databaseUrl).searchParams.get('schema'),
      removedRedisPrefix: app.redisPrefix,
      leakedResourceCount: 0,
    });
  });
  const db = new PrismaClient({ datasources: { db: { url: app.databaseUrl } } });
  cleanup.push(() => db.$disconnect());
  const server = createFulfillmentHarnessServer({
    application: app,
    driver: { runId, loopbackOrigin: owner.origin, driverToken: run.driverToken },
  });
  cleanup.push(async () => {
    await server.stop();
  });
  await airports(db);
  await server.start();
  await server.waitForHealthy(180000);
  const customer = await checkout(page, run, db);
  const bookingIntentId = customer.intent.id;
  const status = page.getByRole('region', { name: 'Card payment' }).getByRole('status');
  const stripe = async () => {
    const ledger = await owner.driver.inspect(runId, 'STRIPE');
    if (ledger.provider !== 'STRIPE') throw Error('Missing Stripe ledger');
    return ledger;
  };
  const supplier = async () => {
    const ledger = await owner.driver.inspect(runId, 'DUFFEL');
    if (ledger.provider !== 'DUFFEL') throw Error('Missing supplier ledger');
    return ledger;
  };
  const journal = () =>
    db.providerOperation.findMany({
      where: { workflow: { bookingIntentId } },
      include: { attempts: { orderBy: { startedAt: 'asc' } } },
    });
  const fault = (
    provider: FaultSelection['provider'],
    purpose: FaultSelection['purpose'],
    outcome: FaultSelection['outcome'],
  ) => owner.driver.selectFault(runId, { bookingIntentId, provider, purpose, outcome });
  expect((await stripe()).paymentIntents).toHaveLength(0);
  const initialSupplier = await supplier();
  expect(initialSupplier.orders).toHaveLength(0);
  return {
    page,
    db,
    owner,
    server,
    run,
    ...customer,
    status,
    stripe,
    supplier,
    journal,
    fault,
    initialSupplier,
  };
}

export type FinancialContext = Awaited<ReturnType<typeof prepare>>;

export function financialCase(
  variant: string,
  description: string,
  check: (ctx: FinancialContext) => Promise<void>,
) {
  test('[' + variant + '] ' + description, async ({ page }, info) => {
    test.setTimeout(600000);
    const cleanup: Cleanup[] = [];
    const failures: unknown[] = [];
    try {
      await check(await prepare(page, variant, cleanup));
    } catch (failure) {
      failures.push(failure);
    }
    for (const close of cleanup.reverse()) {
      try {
        await close();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Financial case and cleanup failed');
    info.annotations.push({ type: 'fulfillment-cleanup', description: 'complete' });
  });
}
