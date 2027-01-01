import assert from 'node:assert/strict';
import test from 'node:test';
import { journeyMap, verifyOutcome, runJourneys } from './journey-outcomes.mjs';

test('each traveler journey maps to independently required cases and observable outcomes', () => {
  const journeys = journeyMap();
  assert.deepEqual(Object.keys(journeys).sort(), [
    'accountIsolation',
    'checkout',
    'fulfillment',
    'handoff',
    'payment',
    'recovery',
    'refund',
    'search',
  ]);
  assert.deepEqual(journeys.recovery.cases.sort(), ['A03.created-lost', 'A03.no-create-lost']);
  assert.match(journeys.refund.cases[0], /replay with a single credit/);
  assert.match(journeys.accountIsolation.cases[0], /foreign account/);
});

test('a refund success screen cannot outweigh missing credits or duplicate provider effects', () => {
  const replay = {
    visible: 'Cancelled & Refunded',
    durable: { credits: 1, amount: 10000, currency: 'USD' },
    provider: { confirmations: 1, refundEffects: 1 },
  };
  verifyOutcome('refund', replay);
  for (const credits of [0, 2]) {
    assert.throws(
      () =>
        verifyOutcome('refund', {
          ...replay,
          durable: { ...replay.durable, credits },
        }),
      /Contradictory/,
    );
  }
  assert.throws(
    () =>
      verifyOutcome('refund', {
        ...replay,
        provider: { confirmations: 1, refundEffects: 2 },
      }),
    /Contradictory/,
  );
});

test('a refused cancellation leaves the booking and simulator unchanged', () => {
  const refusal = {
    visible: '403 for the foreign account and 400 for the expired quote',
    durable: { booking: 'CONFIRMED', refunds: 0, obligation: null },
    provider: { quotes: 0, confirmations: 0, refundEffects: 0 },
  };
  verifyOutcome('accountIsolation', refusal);
  assert.throws(
    () =>
      verifyOutcome('accountIsolation', {
        ...refusal,
        provider: { ...refusal.provider, confirmations: 1 },
      }),
    /Contradictory/,
  );
});

test('a lost supplier response never dispatches twice or creates a second order', () => {
  const recovery = {
    visible: 'Pending while uncertain, then confirmed only for a verified order',
    durable: { dispatchesPerOperation: 1, operationIdUnchanged: true },
    provider: { 'A03.no-create-lost': 0, 'A03.created-lost': 1 },
  };
  verifyOutcome('recovery', recovery);
  assert.throws(
    () =>
      verifyOutcome('recovery', {
        ...recovery,
        provider: { ...recovery.provider, 'A03.created-lost': 2 },
      }),
    /Contradictory/,
  );
  assert.throws(
    () =>
      verifyOutcome('recovery', {
        ...recovery,
        durable: { ...recovery.durable, dispatchesPerOperation: 2 },
      }),
    /Contradictory/,
  );
});

test('local checks run the two controlled lanes once and stop on a child failure', () => {
  const calls = [];
  const invoke = (command, args) => {
    assert.equal(command, process.execPath);
    assert.equal(args[0], 'scripts/ci/e2e-journeys.mjs');
    calls.push(args[1]);
    return { status: 0 };
  };
  runJourneys([], invoke);
  assert.deepEqual(calls, ['booking', 'replay']);
  calls.length = 0;
  assert.deepEqual(runJourneys(['booking'], invoke).sort(), [
    'accountIsolation',
    'checkout',
    'refund',
    'search',
  ]);
  assert.deepEqual(calls, ['booking']);
  assert.throws(() => runJourneys(['bogus'], invoke), /Select/);
  assert.throws(() => runJourneys([], () => ({ status: 1 })), /booking failed/);
  assert.throws(() => runJourneys(['replay'], () => ({ status: null })), /replay failed/);
});
