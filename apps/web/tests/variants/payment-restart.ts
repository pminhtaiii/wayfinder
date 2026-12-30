import { expect } from '@playwright/test';
import { createFulfillmentHarnessServer } from '../../../api/test/fulfillment-harness/server';
import { financialCase, type FinancialContext } from './financial-case';
import { noCapture, operation } from './financial-observations';

// The order operation is committed before the SUPPLIER_UNCERTAIN checkpoint.
// Pause that checkpoint inside the allocated schema, leaving the actual HTTP
// adapter untouched. Losing this transaction must preserve the prepared attempt.
async function stopBeforeSend(ctx: FinancialContext) {
  const { db } = ctx;
  await db.$executeRaw`CREATE FUNCTION block_order_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext(current_schema()), 10030);
      RETURN NEW;
    END;
  $$`;
  await db.$executeRaw`CREATE TRIGGER block_order_checkpoint BEFORE UPDATE OF state ON fulfillment_workflows
    FOR EACH ROW WHEN (NEW.state = 'SUPPLIER_UNCERTAIN') EXECUTE FUNCTION block_order_checkpoint()`;
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(current_schema()), 10030)`;
        await ctx.pay.click();
        await expect
          .poll(
            async () =>
              (await ctx.journal()).some(
                (op) => op.purpose === 'ORDER_CREATE' && op.status === 'PREPARED',
              ),
            { timeout: 90000, intervals: [100, 250] },
          )
          .toBe(true);
        await ctx.server.stop();
        expect((await ctx.supplier()).orders).toHaveLength(0);
      },
      { timeout: 120000 },
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER block_order_checkpoint ON fulfillment_workflows`;
    await db.$executeRaw`DROP FUNCTION block_order_checkpoint()`;
  }
}

for (const mode of ['prepared', 'sent'] as const) {
  financialCase(
    'A10.' + mode + '-restart',
    'restarting the application retains the original order attempt and reconciles it',
    async (ctx) => {
      const { run, owner } = ctx;
      // Allow the first owner to reach the supplier checkpoint before the crash.
      // Its real 60s database lease still expires within the 120s recovery check.
      await ctx.server.control('restart-lease');
      if (mode === 'prepared') {
        await stopBeforeSend(ctx);
      } else {
        await ctx.fault('DUFFEL', 'ORDER_CREATE', 'HELD_LATE_RESPONSE');
        await ctx.pay.click();
        await expect
          .poll(async () => (await ctx.supplier()).pendingResponseIds.length, { timeout: 90000 })
          .toBe(1);
        await ctx.server.stop();
      }
      const before = await operation(ctx, 'ORDER_CREATE');
      expect(before.attempts.filter((a) => a.kind === 'DISPATCH')).toHaveLength(1);
      const ledger = await ctx.supplier();
      expect(ledger.orders).toHaveLength(mode === 'sent' ? 1 : 0);
      await noCapture(ctx, 'requires_capture');
      const replacement = createFulfillmentHarnessServer({
        application: owner.applicationOptions(run.runId),
        driver: { runId: run.runId, loopbackOrigin: owner.origin, driverToken: run.driverToken },
      });
      try {
        await replacement.start();
        await replacement.waitForHealthy(180000);
        if (mode === 'sent')
          await owner.driver.releaseResponse(run.runId, ledger.pendingResponseIds[0]);
        await ctx.page.reload();
        await expect
          .poll(
            async () =>
              (await operation(ctx, 'ORDER_CREATE')).attempts.some(
                (a) => a.kind === 'RECONCILIATION' && a.completedAt,
              ),
            { timeout: 120000 },
          )
          .toBe(true);
        const after = await operation(ctx, 'ORDER_CREATE');
        expect(after.id).toBe(before.id);
        expect(after.attempts.filter((a) => a.kind === 'DISPATCH').map((a) => a.id)).toEqual([
          before.attempts[0].id,
        ]);
        expect((await ctx.supplier()).orders).toEqual(ledger.orders);
        if (mode === 'prepared') {
          await noCapture(ctx, 'requires_capture');
          expect(after.status).toBe('UNRESOLVED');
        } else {
          await expect
            .poll(async () => (await ctx.stripe()).paymentIntents[0].status, { timeout: 90000 })
            .toBe('succeeded');
          expect((await ctx.stripe()).sideEffectCount).toBe(4);
          expect((await operation(ctx, 'ORDER_CREATE')).providerObjectId).toBe(ledger.orders[0].id);
        }
      } finally {
        await replacement.stop();
      }
    },
  );
}
