import { expect } from '@playwright/test';
import { financialCase, type FinancialContext } from './financial-case';
import {
  confirmed,
  noCapture,
  operation,
  pending,
  waitForOperation,
} from './financial-observations';

async function deliverLatest(ctx: FinancialContext) {
  const ledger = await ctx.stripe();
  const eventId = ledger.pendingEventIds[ledger.pendingEventIds.length - 1];
  const delivery = await ctx.owner.driver.releaseEvent(ctx.run.runId, eventId, 2, [0, 1]);
  expect(delivery.acceptedStatuses).toEqual([200, 200]);
  await expect
    .poll(() => ctx.db.paymentEvent.count({ where: { stripeEventId: eventId } }), {
      timeout: 30000,
    })
    .toBe(1);
}

for (const late of [false, true]) {
  const outcome = late ? 'CREATE_COMMITTED_LOST_RESPONSE' : 'PROCESSING';
  financialCase(
    late ? 'A07.late-release' : 'A07.release-unknown',
    'authorization release must be evidenced before failure is final',
    async (ctx) => {
      await ctx.fault('DUFFEL', 'ORDER_CREATE', 'DEFINITIVE_REJECTION');
      await ctx.fault('STRIPE', 'AUTHORIZATION_RELEASE', outcome);
      await ctx.pay.click();
      await waitForOperation(ctx, 'AUTHORIZATION_RELEASE', 'UNRESOLVED');
      const before = await operation(ctx, 'AUTHORIZATION_RELEASE');
      await pending(ctx);
      expect((await ctx.supplier()).orders).toHaveLength(0);
      await noCapture(ctx, late ? 'canceled' : 'processing');
      if (late) {
        await deliverLatest(ctx);
        await waitForOperation(ctx, 'AUTHORIZATION_RELEASE', 'CONFIRMED');
        await expect(ctx.status).toContainText('Payment was unsuccessful', { timeout: 60000 });
      }
      const after = await operation(ctx, 'AUTHORIZATION_RELEASE');
      expect(after.id).toBe(before.id);
      expect(after.attempts.filter((a) => a.kind === 'DISPATCH')).toHaveLength(1);
      expect((await ctx.stripe()).sideEffectCount).toBe(4);
    },
  );

  financialCase(
    late ? 'A07.late-refund' : 'A07.refund-unknown',
    'a real captured booking is cancelled before the customer refund',
    async (ctx) => {
      await ctx.pay.click();
      await confirmed(ctx);
      const booking = await ctx.db.booking.findUniqueOrThrow({
        where: { bookingIntentId: ctx.intent.id },
      });
      await ctx.fault('STRIPE', 'REFUND', outcome);
      await ctx.page.goto(ctx.run.frontendUrl + '/bookings/' + booking.id);
      await ctx.page.getByRole('button', { name: 'Cancel booking', exact: true }).click();
      await ctx.page.getByRole('checkbox', { name: /I understand/ }).check();
      await ctx.page.getByRole('button', { name: 'Confirm Cancellation', exact: true }).click();
      await waitForOperation(ctx, 'REFUND', 'UNRESOLVED');
      const before = await operation(ctx, 'REFUND');
      const ledger = await ctx.stripe();
      expect(ledger.refunds).toMatchObject([
        { paymentIntentId: ledger.paymentIntents[0].id, status: late ? 'succeeded' : 'pending' },
      ]);
      expect(ledger.refunds[0].amount).toBeGreaterThan(0);
      expect(ledger.refunds[0].amount).toBeLessThanOrEqual(ctx.amount);
      expect((await ctx.supplier()).orders).toMatchObject([{ status: 'CANCELLED' }]);
      expect(
        await ctx.db.payment.count({
          where: { bookingIntentId: ctx.intent.id, status: 'REFUNDED' },
        }),
      ).toBe(0);
      await expect(
        ctx.page.getByText(/refund pending|refund processing|refund_pending/i).first(),
      ).toBeVisible({ timeout: 30000 });
      if (late) {
        await deliverLatest(ctx);
        await waitForOperation(ctx, 'REFUND', 'CONFIRMED');
      }
      const after = await operation(ctx, 'REFUND');
      expect(after.id).toBe(before.id);
      expect(after.attempts.filter((a) => a.kind === 'DISPATCH')).toHaveLength(1);
      expect((await ctx.stripe()).refunds).toEqual(ledger.refunds);
    },
  );
}

financialCase(
  'A08.short-authorization',
  'a hold shorter than the dispatch margin cannot authorize an order',
  async (ctx) => {
    await ctx.fault('STRIPE', 'AUTHORIZATION', 'SHORT_HOLD');
    await ctx.pay.click();
    await waitForOperation(ctx, 'AUTHORIZATION', 'UNRESOLVED');
    await pending(ctx);
    expect((await ctx.journal()).some((op) => op.purpose === 'ORDER_CREATE')).toBe(false);
    expect((await ctx.supplier()).orders).toHaveLength(0);
    await noCapture(ctx, 'requires_capture');
  },
);

for (const late of [false, true]) {
  financialCase(
    late ? 'A08.late-order' : 'A08.expired',
    'expiry of a hold does not establish that an order is absent',
    async (ctx) => {
      await ctx.fault('STRIPE', 'AUTHORIZATION', 'EARLY_EXPIRY');
      await ctx.fault(
        'DUFFEL',
        'ORDER_CREATE',
        late ? 'CREATE_COMMITTED_LOST_RESPONSE' : 'NO_CREATE_LOST_RESPONSE',
      );
      if (late)
        for (let i = 0; i < 8; i++) await ctx.fault('DUFFEL', 'RECONCILE', 'ZERO_CANDIDATES');
      await ctx.pay.click();
      await waitForOperation(ctx, 'ORDER_CREATE', 'UNRESOLVED');
      await noCapture(ctx, 'requires_capture');
      const { runId } = ctx.run;
      await ctx.owner.driver.advanceClock(runId, 601000, 100);
      await noCapture(ctx, 'canceled');
      await deliverLatest(ctx);
      await pending(ctx);
      expect((await operation(ctx, 'ORDER_CREATE')).status).toBe('UNRESOLVED');
      if (late) {
        await ctx.owner.driver.clearDiscoveryFault(runId, ctx.intent.id);
        await ctx.owner.driver.advanceClock(runId, 61000, 100);
        await expect
          .poll(
            async () =>
              (
                await ctx.db.fulfillmentWorkflow.findUniqueOrThrow({
                  where: { bookingIntentId: ctx.intent.id },
                })
              ).state,
            { timeout: 90000 },
          )
          .toBe('COMPENSATING');
      }
      expect((await ctx.supplier()).orders).toHaveLength(late ? 1 : 0);
      expect(
        (await operation(ctx, 'ORDER_CREATE')).attempts.filter((a) => a.kind === 'DISPATCH'),
      ).toHaveLength(1);
      await noCapture(ctx, 'canceled');
    },
  );
}
