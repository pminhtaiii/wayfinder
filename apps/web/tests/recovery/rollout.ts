import { expect } from '@playwright/test';
import { financialCase, type FinancialContext } from '../variants/financial-case';
import { authenticate, confirmed, create, deliver, heldOrder, workflow } from './requests';

const wait = { timeout: 90000 };

async function reservedOnce(ctx: FinancialContext) {
  const row = await workflow(ctx);
  const payments = await ctx.db.payment.findMany({ where: { bookingIntentId: ctx.intent.id } });
  expect(payments).toHaveLength(1);
  expect(row.currentPaymentId).toBe(payments[0].id);
  const operations = (await ctx.journal()).filter((o) => o.purpose === 'PAYMENT_INTENT_CREATE');
  expect(operations).toHaveLength(1);
  expect(operations[0].attempts.filter((a) => a.kind === 'DISPATCH')).toHaveLength(1);
  const ledger = await ctx.stripe();
  expect(ledger.paymentIntents).toHaveLength(1);
  expect(ledger.paymentIntents[0].amount).toBe(ctx.amount);
  if (payments[0].stripePaymentIntentId !== null)
    expect(payments[0].stripePaymentIntentId).toBe(ledger.paymentIntents[0].id);
  return payments[0];
}

financialCase(
  'A17.disabled',
  'off-mode create keeps the legacy response and leaves the journal empty',
  async (ctx) => {
    const headers = await authenticate(ctx);
    await ctx.server.control('disable');
    const key = 'legacy-' + ctx.intent.id;
    expect(await create(ctx, headers, key)).toBe(201);
    expect(await create(ctx, headers, key)).toBe(201);
    expect(
      await ctx.db.fulfillmentWorkflow.count({ where: { bookingIntentId: ctx.intent.id } }),
    ).toBe(0);
    expect(await ctx.journal()).toHaveLength(0);
    expect((await ctx.stripe()).paymentIntents).toHaveLength(1);
  },
);

financialCase('A17.enabled', 'enabled checkout records a complete journal', async (ctx) => {
  await ctx.pay.click();
  await expect(ctx.status).toHaveText('Booking confirmed. Payment received.', wait);
  await confirmed(ctx);
  await reservedOnce(ctx);
  for (const purpose of ['PAYMENT_INTENT_CREATE', 'ORDER_CREATE', 'CAPTURE'])
    expect(await ctx.journal()).toContainEqual(
      expect.objectContaining({ purpose, status: 'CONFIRMED' }),
    );
});

for (const action of ['held', 'events', 'retry']) {
  financialCase(
    'A17.rollback-' + action,
    'enrollment survives flag rollback during supplier dispatch and ' + action,
    async (ctx) => {
      const headers = await authenticate(ctx);
      const response = await heldOrder(ctx);
      const initial = await workflow(ctx);
      await ctx.server.control('disable');
      if (action === 'events') await deliver(ctx);
      if (action === 'retry')
        expect([201, 202, 409]).toContain(await create(ctx, headers, 'retry-' + ctx.intent.id));
      expect((await workflow(ctx)).id).toBe(initial.id);
      expect((await ctx.stripe()).paymentIntents.map((p) => p.status)).toEqual([
        'requires_capture',
      ]);
      expect((await ctx.supplier()).orders).toHaveLength(1);
      await ctx.owner.driver.releaseResponse(ctx.run.runId, response);
      await confirmed(ctx);
      await reservedOnce(ctx);
      expect(
        (await ctx.journal()).filter((o) =>
          ['ORDER_CANCEL', 'REFUND', 'AUTHORIZATION_RELEASE'].includes(o.purpose),
        ),
      ).toHaveLength(0);
    },
  );
}

financialCase('A21.cross-key', 'two concurrent HTTP keys reserve only one intent', async (ctx) => {
  const headers = await authenticate(ctx);
  const codes = await Promise.all(
    ['one', 'two'].map((k) => create(ctx, headers, k + '-' + ctx.intent.id)),
  );
  expect(codes).toContain(201);
  for (const code of codes) expect([201, 202, 409]).toContain(code);
  await reservedOnce(ctx);
  expect((await ctx.supplier()).orders).toHaveLength(0);
});

financialCase(
  'A21.expired-key',
  'expiration of the HTTP cache cannot create a second intent',
  async (ctx) => {
    const headers = await authenticate(ctx);
    const key = 'expiry-' + ctx.intent.id;
    expect(await create(ctx, headers, key)).toBe(201);
    const initial = await reservedOnce(ctx);
    await ctx.db.idempotencyKey.update({
      where: { key },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect([201, 202, 409]).toContain(await create(ctx, headers, key));
    expect((await reservedOnce(ctx)).id).toBe(initial.id);
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);

financialCase(
  'A21.lost-intent',
  'lost intent response blocks duplicate intent creation',
  async (ctx) => {
    const headers = await authenticate(ctx);
    await ctx.fault('STRIPE', 'PAYMENT_INTENT_CREATE', 'CREATE_COMMITTED_LOST_RESPONSE');
    await ctx.pay.click();
    await expect
      .poll(
        async () =>
          (await ctx.journal()).some(
            (o) => o.purpose === 'PAYMENT_INTENT_CREATE' && o.status === 'UNRESOLVED',
          ),
        wait,
      )
      .toBe(true);
    expect((await reservedOnce(ctx)).stripePaymentIntentId).toBeNull();
    expect([201, 202, 409]).toContain(await create(ctx, headers, 'lost-' + ctx.intent.id));
    await reservedOnce(ctx);
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);

for (const late of [false, true]) {
  financialCase(
    late ? 'A21.late-authorization' : 'A21.prepared',
    'interrupted card confirmation ' +
      (late ? 'receives signed evidence' : 'does not create an order'),
    async (ctx) => {
      const path = ctx.run.providerUrls.stripe + '/v1/payment_intents/confirm';
      let intercepted = false;
      await ctx.page.route(path, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        if (late) await route.fetch({ maxRedirects: 0 });
        intercepted = true;
        await route.abort();
      });
      await ctx.pay.click();
      await expect.poll(() => intercepted, wait).toBe(true);
      await reservedOnce(ctx);
      expect((await ctx.supplier()).orders).toHaveLength(0);
      expect((await ctx.stripe()).paymentIntents[0].status).toBe(
        late ? 'requires_capture' : 'requires_payment_method',
      );
      if (late) {
        await deliver(ctx);
        const payment = await reservedOnce(ctx);
        await expect
          .poll(
            () =>
              ctx.db.paymentEvent.count({ where: { paymentId: payment.id, source: 'WEBHOOK' } }),
            wait,
          )
          .toBeGreaterThan(0);
        // The customer lost the browser response. A webhook must put that
        // unresolved hold on the recovery queue without issuing an order.
        await expect
          .poll(async () => (await workflow(ctx)).firstUncertainAt != null, wait)
          .toBe(true);
        expect((await ctx.supplier()).orders).toHaveLength(0);
      } else {
        await ctx.page.reload();
        await expect(ctx.status).toContainText(
          'Waiting for payment and booking confirmation',
          wait,
        );
        expect((await ctx.supplier()).orders).toHaveLength(0);
      }
      await reservedOnce(ctx);
    },
  );
}
