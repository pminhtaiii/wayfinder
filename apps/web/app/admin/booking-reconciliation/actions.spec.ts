import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';

const local = createRequire(import.meta.url);
let session: { accessToken: string } | null = null;
const auth = { getServerSession: async () => session };
for (const [name, replacement] of [
  ['next-auth', auth],
  ['server-only', {}],
] as const) {
  const path = local.resolve(name);
  const previous = local.cache[path];
  const mock = new Module(path);
  mock.exports = replacement;
  local.cache[path] = mock;
  after(() => {
    if (previous) local.cache[path] = previous;
    else delete local.cache[path];
  });
}
const original = globalThis.fetch;
after(() => {
  globalThis.fetch = original;
});
const id = '11111111-1111-4111-8111-111111111111';
const row = {
  id,
  state: 'CAPTURE_UNCERTAIN',
  firstUncertainAt: '2026-01-01T01:00:00.000Z',
  escalatedAt: null,
  lastReconciledAt: null,
  nextReconcileAt: null,
};
let actions: typeof import('./actions');
before(async () => {
  actions = await import('./actions');
});
let calls: string[] = [];
let response: unknown;
let status = 200;
beforeEach(() => {
  calls = [];
  response = [];
  status = 200;
  session = { accessToken: 'fixture' };
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.body, undefined);
    calls.push(init?.method + ' ' + new URL(String(url)).pathname);
    return Response.json(response, { status });
  };
});

test('a missing session stops requests and the API role refusal is preserved', async () => {
  session = null;
  assert.deepEqual(await actions.listCases(), { ok: false, reason: 'unauthenticated' });
  assert.deepEqual(await actions.reconcile(id), { ok: false, reason: 'unauthenticated' });
  assert.deepEqual(calls, []);
  session = { accessToken: 'fixture' };
  status = 403;
  response = { message: 'sensitive' };
  assert.deepEqual(await actions.loadCase(id), { ok: false, reason: 'forbidden' });
  assert.deepEqual(await actions.reconcile(id), { ok: false, reason: 'forbidden' });
});

test('only active cases are listed and detail strips raw provider records', async () => {
  response = [
    { ...row, provider: 'private' },
    { ...row, state: 'COMPLETED' },
  ];
  assert.deepEqual(await actions.listCases(), { ok: true, data: [row] });
  const operation = { purpose: 'CAPTURE', status: 'UNRESOLVED', lastObservedAt: null };
  response = { ...row, operations: [{ ...operation, raw: 'private' }] };
  assert.deepEqual(await actions.loadCase(id), {
    ok: true,
    data: { ...row, operations: [operation] },
  });
  assert.deepEqual(calls, [
    'GET /api/admin/booking-reconciliation',
    'GET /api/admin/booking-reconciliation/' + id,
  ]);
});

test('refuses invalid commands and mismatched records and sends only one reconcile request', async () => {
  assert.equal((await actions.reconcile('../force')).ok, false);
  assert.equal((await actions.loadCase(id + '/refund')).ok, false);
  assert.deepEqual(calls, []);
  response = { ...row, id: '22222222-2222-4222-8222-222222222222', operations: [] };
  assert.equal((await actions.loadCase(id)).ok, false);
  response = { outcome: 'busy', private: 'hidden' };
  assert.deepEqual(await actions.reconcile(id), { ok: true, data: { outcome: 'busy' } });
  assert.deepEqual(calls.slice(1), ['POST /api/admin/booking-reconciliation/' + id + '/reconcile']);
});

test('shows expiry context and accepts a verified order without exposing provider data', async () => {
  const timing = { authorizationExpiresAt: '2026-01-01T01:10:00.000Z', recoveryMarginMs: 180000 };
  response = [{ ...row, ...timing, currentPayment: { private: true } }];
  assert.deepEqual(await actions.listCases(), { ok: true, data: [{ ...row, ...timing }] });
  response = { outcome: 'order-verified' };
  assert.deepEqual(await actions.reconcile(id), { ok: true, data: response });
});
