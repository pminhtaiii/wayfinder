import { createHmac, randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { financialCase } from './financial-case';
import { confirmed } from './financial-observations';

financialCase(
  'A09.double-submit',
  'two clicks in one browser turn produce one financial effect',
  async (ctx) => {
    await ctx.pay.evaluate((button) => {
      if (!(button instanceof HTMLButtonElement)) throw Error('Missing payment button');
      button.click();
      button.click();
    });
    await confirmed(ctx);
  },
);

financialCase(
  'A09.expired-key',
  'a replay after HTTP key expiry still finds one captured booking',
  async (ctx) => {
    const [request] = await Promise.all([
      ctx.page.waitForRequest(
        (r) =>
          r.method() === 'POST' &&
          Boolean(r.headers()['next-action']) &&
          Boolean(r.postData()?.includes('"paymentId"')) &&
          Boolean(r.postData()?.includes(ctx.intent.id)),
        { timeout: 90000 },
      ),
      ctx.pay.click(),
    ]);
    await confirmed(ctx);
    const payment = await ctx.db.payment.findFirstOrThrow({
      where: { bookingIntentId: ctx.intent.id },
    });
    const expired = await ctx.db.idempotencyKey.updateMany({
      where: {
        customerId: ctx.run.customer.id,
        key: 'confirm:' + ctx.intent.id + ':' + payment.id,
      },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(expired.count).toBe(1);
    expect(new URL(request.url()).origin).toBe(ctx.run.frontendUrl);
    const response = await ctx.page.request.fetch(request, { maxRedirects: 0 });
    expect(response.ok()).toBe(true);
    await response.dispose();
    await confirmed(ctx);
  },
);

for (const variant of ['duplicate', 'delayed', 'out-of-order'] as const) {
  financialCase(
    'A09.' + variant,
    'signed event delivery cannot regress a confirmed payment',
    async (ctx) => {
      await ctx.pay.click();
      await confirmed(ctx);
      const events = (await ctx.stripe()).pendingEventIds;
      expect(events).toHaveLength(2);
      // Authorization precedes capture at the simulator. Deliver its event late,
      // or explicitly reverse the original sequence and deliver both.
      const order = variant === 'out-of-order' ? [1, 0] : variant === 'duplicate' ? [1] : [0];
      const copies = variant === 'duplicate' ? 2 : 1;
      for (const index of order) {
        const id = events[index];
        const result = await ctx.owner.driver.releaseEvent(
          ctx.run.runId,
          id,
          copies,
          copies === 2 ? [0, 1] : [0],
        );
        expect(result.acceptedStatuses).toEqual(Array(copies).fill(200));
        await expect
          .poll(() => ctx.db.paymentEvent.count({ where: { stripeEventId: id } }), {
            timeout: 30000,
          })
          .toBe(1);
        await confirmed(ctx);
      }
    },
  );
}

for (const variant of ['bad-signature', 'stale-signature'] as const) {
  financialCase(
    'A09.' + variant,
    'untrusted signed events are rejected at the application endpoint',
    async (ctx) => {
      await ctx.pay.click();
      await confirmed(ctx);
      const intent = (await ctx.stripe()).paymentIntents[0];
      const id = 'evt_' + randomUUID().replaceAll('-', '');
      const timestamp = Math.floor(Date.now() / 1000) - (variant === 'stale-signature' ? 600 : 0);
      const body = JSON.stringify({
        id,
        object: 'event',
        type: 'payment_intent.canceled',
        created: timestamp,
        livemode: false,
        data: { object: { id: intent.id, object: 'payment_intent', status: 'canceled' } },
      });
      const digest = createHmac(
        'sha256',
        variant === 'bad-signature'
          ? 'wrong-fixture'
          : ctx.run.applicationCredentials.stripeWebhookSecret,
      )
        .update(timestamp + '.' + body)
        .digest('hex');
      const response = await fetch(ctx.run.apiUrl + '/api/payments/webhook', {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': 't=' + timestamp + ',v1=' + digest,
        },
        body,
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toContain('signature verification failed');
      expect(await ctx.db.paymentEvent.count({ where: { stripeEventId: id } })).toBe(0);
      await confirmed(ctx);
    },
  );
}
