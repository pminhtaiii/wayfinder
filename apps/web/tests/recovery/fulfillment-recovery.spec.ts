import './rollout';
import { expect } from '@playwright/test';
import { financialCase, type FinancialContext } from '../variants/financial-case';
import { authenticate, confirmed, heldOrder, queue, workflow } from './requests';

const wait = { timeout: 90000 };
const minute = 60000;
async function pending(ctx: FinancialContext, lost = false) {
  await ctx.fault(
    'DUFFEL',
    'ORDER_CREATE',
    lost ? 'CREATE_COMMITTED_LOST_RESPONSE' : 'NO_CREATE_LOST_RESPONSE',
  );
  if (lost) {
    // Keep discovery empty through queue escalation and operator login.
    for (let read = 0; read < 32; read++) await ctx.fault('DUFFEL', 'RECONCILE', 'ZERO_CANDIDATES');
  }
  await ctx.pay.click();
  await expect
    .poll(
      async () =>
        (await ctx.db.fulfillmentWorkflow.findUnique({ where: { bookingIntentId: ctx.intent.id } }))
          ?.firstUncertainAt != null,
      wait,
    )
    .toBe(true);
  await expect.poll(async () => (await workflow(ctx)).ownerToken, wait).toBeNull();
  return workflow(ctx);
}

async function escalate(ctx: FinancialContext, ms = 15 * minute) {
  const first = (await workflow(ctx)).firstUncertainAt;
  expect(first).not.toBeNull();
  await ctx.server.control(ms);
  await expect.poll(async () => (await workflow(ctx)).escalatedAt !== null, wait).toBe(true);
  const row = await workflow(ctx);
  expect(row.firstUncertainAt).toEqual(first);
  expect(row.lastReconciledAt).not.toBeNull();
  expect(row.state).toBe('SUPPLIER_UNCERTAIN');
  expect((await ctx.stripe()).paymentIntents.map((p) => p.status)).toEqual(['requires_capture']);
  return row;
}

async function operator(ctx: FinancialContext, id: string) {
  const headers = await authenticate(ctx, true);
  const { page, run } = ctx;
  await page.context().clearCookies();
  await page.goto(run.frontendUrl + '/login');
  await page.getByLabel('Email address', { exact: true }).fill('operator-' + run.customer.email);
  await page.getByLabel('Password', { exact: true }).fill(run.customer.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(run.frontendUrl + '/dashboard', wait);
  await page.goto(run.frontendUrl + queue + '?caseId=' + id);
  await expect(page.getByRole('link').filter({ hasText: id })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconcile', exact: true })).toBeVisible();
  return headers;
}

financialCase(
  'A11.takeover-late-response',
  'a former owner records evidence without advancing the workflow',
  async (ctx) => {
    await ctx.server.control('short-lease');
    const headers = await authenticate(ctx, true);
    // Keep the successor from independently confirming the order. A capture
    // after release would then indicate that stale evidence advanced state.
    for (let read = 0; read < 32; read++) {
      await ctx.fault('DUFFEL', 'RECONCILE', 'ZERO_CANDIDATES');
    }
    const response = await heldOrder(ctx);
    const before = await workflow(ctx);
    expect(before.ownerToken).not.toBeNull();
    await expect
      .poll(async () => {
        const rows = await ctx.db.$queryRaw<
          { expired: boolean }[]
        >`SELECT clock_timestamp() > ${before.leaseExpiresAt}::timestamptz AS expired`;
        return rows[0].expired;
      }, wait)
      .toBe(true);
    const takeover = await ctx.page.request.post(
      ctx.run.apiUrl + '/api' + queue + '/' + before.id + '/reconcile',
      { headers },
    );
    expect(takeover.ok()).toBe(true);
    expect((await workflow(ctx)).fence).toBeGreaterThan(before.fence);
    const dispatch = (await ctx.journal())
      .find((operation) => operation.purpose === 'ORDER_CREATE')
      ?.attempts.find((attempt) => attempt.kind === 'DISPATCH');
    if (!dispatch) throw Error('Missing original supplier dispatch');
    const evidence = () =>
      ctx.db.paymentEvent.count({
        where: { providerAttemptId: dispatch.id, outcomeClass: 'CONFIRMED' },
      });
    expect(await evidence()).toBe(0);
    await ctx.owner.driver.releaseResponse(ctx.run.runId, response);
    await expect.poll(evidence, wait).toBe(1);
    const retained = (await ctx.journal())
      .flatMap((operation) => operation.attempts)
      .find((attempt) => attempt.id === dispatch.id);
    expect(retained?.normalizedOutcome).toBe(dispatch.normalizedOutcome);
    expect((await ctx.supplier()).orders).toHaveLength(1);
    expect(
      (await ctx.journal())
        .filter((o) => o.purpose === 'ORDER_CREATE')
        .flatMap((o) => o.attempts.filter((a) => a.kind === 'DISPATCH')),
    ).toHaveLength(1);
    expect((await ctx.stripe()).paymentIntents[0].status).toBe('requires_capture');
  },
);

financialCase(
  'A12.operator-race',
  'an operator and a due worker share the same claim',
  async (ctx) => {
    await pending(ctx);
    const row = await escalate(ctx);
    await operator(ctx, row.id);
    await Promise.all([
      ctx.server.control(minute),
      ctx.page.getByRole('button', { name: 'Reconcile', exact: true }).click(),
    ]);
    await expect
      .poll(
        () =>
          ctx.db.auditLog.count({
            where: { action: 'fulfillment_reconcile', resourceId: row.id, userId: { not: null } },
          }),
        wait,
      )
      .toBe(1);
    expect((await workflow(ctx)).firstUncertainAt).toEqual(row.firstUncertainAt);
    expect((await ctx.supplier()).orders).toHaveLength(0);
    expect((await ctx.stripe()).refunds).toHaveLength(0);
  },
);

financialCase(
  'A12.resolved-noop',
  'operator retry after confirmation is audited without another dispatch',
  async (ctx) => {
    const headers = await authenticate(ctx, true);
    await ctx.pay.click();
    await expect(ctx.status).toHaveText('Booking confirmed. Payment received.', wait);
    await confirmed(ctx);
    const row = await workflow(ctx);
    const before = await ctx.journal();
    const response = await ctx.page.request.post(
      ctx.run.apiUrl + '/api' + queue + '/' + row.id + '/reconcile',
      { headers },
    );
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({ outcome: 'resolved' });
    expect(await ctx.journal()).toEqual(before);
    expect(
      await ctx.db.auditLog.count({
        where: { resourceId: row.id, userId: { not: null }, action: 'fulfillment_reconcile' },
      }),
    ).toBe(1);
  },
);

financialCase(
  'A13.backoff',
  'bounded retries preserve the original uncertainty timestamp',
  async (ctx) => {
    const initial = await pending(ctx);
    await expect.poll(async () => (await workflow(ctx)).lastReconciledAt !== null, wait).toBe(true);
    let previous = await workflow(ctx);
    for (const advance of [minute, 15 * minute, minute]) {
      await ctx.server.control(advance);
      await expect
        .poll(async () => (await workflow(ctx)).lastReconciledAt!.getTime(), wait)
        .toBeGreaterThan(previous.lastReconciledAt!.getTime());
      previous = await workflow(ctx);
      const delay = previous.nextReconcileAt!.getTime() - previous.lastReconciledAt!.getTime();
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(minute);
      expect(previous.firstUncertainAt).toEqual(initial.firstUncertainAt);
    }
    expect(previous.escalatedAt).not.toBeNull();
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);

for (const early of [false, true]) {
  financialCase(
    early ? 'A13.early-expiry' : 'A13.escalation',
    'operator queue observes the earlier financial deadline',
    async (ctx) => {
      if (early) await ctx.fault('STRIPE', 'AUTHORIZATION', 'EARLY_EXPIRY');
      const initial = await pending(ctx);
      expect(initial.escalatedAt).toBeNull();
      const row = await escalate(ctx, early ? 8 * minute : 15 * minute);
      const age = row.escalatedAt!.getTime() - row.firstUncertainAt!.getTime();
      if (early) expect(age).toBeLessThan(15 * minute);
      else expect(age).toBe(15 * minute);
      await operator(ctx, row.id);
      if (early) await expect(ctx.page.getByText('Authorization expires')).toBeVisible();
    },
  );
}

financialCase(
  'A14.still-unknown',
  'continued polling leaves missing evidence active',
  async (ctx) => {
    await pending(ctx);
    const row = await escalate(ctx);
    await ctx.server.control(2 * minute);
    await expect
      .poll(async () => (await workflow(ctx)).lastReconciledAt!.getTime(), wait)
      .toBeGreaterThan(row.lastReconciledAt!.getTime());
    expect((await workflow(ctx)).escalatedAt).toEqual(row.escalatedAt);
    await operator(ctx, row.id);
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);

financialCase(
  'A14.late-resolution',
  'validated late supplier evidence retires the active case',
  async (ctx) => {
    await pending(ctx, true);
    const row = await escalate(ctx);
    const headers = await operator(ctx, row.id);
    await ctx.owner.driver.clearDiscoveryFault(ctx.run.runId, ctx.intent.id);
    await ctx.server.control(2 * minute);
    await confirmed(ctx);
    const response = await ctx.page.request.get(ctx.run.apiUrl + '/api' + queue, { headers });
    expect(response.ok()).toBe(true);
    expect(await response.json()).not.toContainEqual(expect.objectContaining({ id: row.id }));
    expect(await ctx.db.auditLog.count({ where: { resourceId: row.id } })).toBeGreaterThan(0);
  },
);

financialCase(
  'A15.forbidden',
  'customer cannot view or reconcile workflow records',
  async (ctx) => {
    const headers = await authenticate(ctx);
    const row = await pending(ctx);
    await ctx.page.goto(ctx.run.frontendUrl + queue);
    await expect(ctx.page.getByRole('main').getByRole('alert')).toContainText(
      'Administrator access is required',
    );
    const url = ctx.run.apiUrl + '/api' + queue;
    for (const path of ['', '/' + row.id])
      expect((await ctx.page.request.get(url + path, { headers })).status()).toBe(403);
    expect(
      (await ctx.page.request.post(url + '/' + row.id + '/reconcile', { headers })).status(),
    ).toBe(403);
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);

financialCase(
  'A15.unsupported-actions',
  'even an operator cannot force financial outcomes',
  async (ctx) => {
    await pending(ctx);
    const row = await escalate(ctx);
    const headers = await operator(ctx, row.id);
    const before = (await ctx.stripe()).sideEffectCount;
    for (const action of ['force', 'retry', 'release', 'cancel', 'refund', 'close']) {
      await expect(ctx.page.getByRole('button', { name: action, exact: true })).toHaveCount(0);
      expect(
        (
          await ctx.page.request.post(
            ctx.run.apiUrl + '/api' + queue + '/' + row.id + '/' + action,
            { headers },
          )
        ).status(),
      ).toBe(404);
    }
    expect((await workflow(ctx)).state).toBe(row.state);
    expect((await ctx.stripe()).sideEffectCount).toBe(before);
    expect((await ctx.supplier()).orders).toHaveLength(0);
  },
);
