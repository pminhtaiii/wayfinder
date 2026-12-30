import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import Reporter from '../../scripts/ci/fulfillment-reporter.cjs';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';
import { runAcceptance } from '../../scripts/ci/run-fulfillment-acceptance.mjs';

const id = 'a'.repeat(64);
function fixture({ missing, service, mutate, fail, changeReport } = {}) {
  const calls = [];
  const files = [];
  const runtime = {
    exists: (path) => !missing || !path.endsWith(missing),
    readConfig: () => ({ testTimeout: 180_000 }),
    docker(...args) {
      calls.push(args[0]);
      if (service === args[0]) throw Error('unavailable');
      if (args[0] === 'run') {
        assert.ok(args.includes('127.0.0.1::5432'));
        assert.ok(args.includes('POSTGRES_DB=fulfillment_recovery_test'));
        return id;
      }
      assert.equal(args[0] === 'exec' ? args[3] : args[1], id);
      if (args[0] === 'port') return service === 'public' ? '0.0.0.0:1234' : '127.0.0.1:1234';
      if (args[0] === 'exec') return '1';
      assert.equal(args[0], 'stop');
      return id;
    },
    async launch(lane, args, { env }) {
      calls.push(lane);
      files.push(env.FULFILLMENT_EVIDENCE);
      assert.equal(env.STRIPE_SECRET_KEY, undefined);
      assert.equal(env.DUFFEL_ACCESS_TOKEN, undefined);
      assert.match(
        env.DATABASE_URL,
        /^postgresql:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:1234\/fulfillment_recovery_test$/,
      );
      assert.equal(env.FULFILLMENT_HARNESS_ADMIN_DATABASE_URL, env.DATABASE_URL);
      assert.match(env.NODE_OPTIONS, /node-network-guard/);
      assert.doesNotMatch(args.join(' '), /sandbox|provider-contract/);
      const reporter = new Reporter();
      const variants = JSON.parse(env.FULFILLMENT_VARIANTS);
      const saved = { ...process.env };
      try {
        Object.assign(process.env, env);
        if (lane === 'browser') {
          assert.deepEqual(variants, requiredVariants);
          assert.ok(args.includes('--retries=0'));
          const tests = variants.map((variant) => ({
            title: '[' + variant + '] customer journey',
            expectedStatus: 'passed',
            results: [
              {
                status: 'passed',
                retry: 0,
                annotations: [{ type: 'fulfillment-cleanup', description: 'complete' }],
              },
            ],
          }));
          mutate?.(tests, lane);
          reporter.onBegin({}, { allTests: () => tests });
          await reporter.onEnd({ status: 'passed' });
        } else {
          assert.ok(args.includes('--runTestsByPath'));
          assert.ok(args.includes('--runInBand'));
          const tests = variants.map((variant) => ({
            title: '[' + variant + '] database outcome',
            status: 'passed',
            invocations: 1,
            duration: 131000,
          }));
          mutate?.(tests, lane);
          await reporter.onRunComplete(null, { testResults: [{ testResults: tests }] });
        }
      } finally {
        for (const k of Object.keys(env)) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
      const evidence = JSON.parse(readFileSync(env.FULFILLMENT_EVIDENCE, 'utf8'));
      changeReport?.(evidence, lane);
      writeFileSync(env.FULFILLMENT_EVIDENCE, JSON.stringify(evidence));
      return fail === lane ? 1 : 0;
    },
  };
  return { run: () => runAcceptance(runtime), calls, files };
}

test('all controlled lanes must pass in one disposable service lifetime', async () => {
  const f = fixture();
  assert.equal(await f.run(), requiredVariants.length);
  assert.deepEqual(f.calls, [
    'run',
    'port',
    'exec',
    'lifecycle',
    'reconciliation',
    'timeout',
    'browser',
    'stop',
  ]);
  assert.equal(new Set(f.files).size, 4);
  assert.ok(f.files.every((file) => !existsSync(file)));
});

test('missing prerequisites and insufficient timeout fail before starting PostgreSQL', async () => {
  for (const missing of [
    'fulfillment-payment-lifecycle.e2e-spec.ts',
    'fulfillment-reconciliation.e2e-spec.ts',
    'fulfillment-provider-timeout.e2e-spec.ts',
    'fulfillment-recovery.spec.ts',
    'jest-fulfillment-timeout.json',
  ]) {
    const f = fixture({ missing });
    await assert.rejects(f.run(), /prerequisite/);
    assert.deepEqual(f.calls, []);
  }
  await assert.rejects(
    runAcceptance({ exists: () => true, readConfig: () => ({ testTimeout: 30000 }) }),
    /budget/,
  );
});

test('unavailable services, unsafe port mappings, failed lanes and failed cleanup are fatal', async () => {
  for (const opts of [
    { service: 'run' },
    { service: 'public' },
    { service: 'stop' },
    ...['lifecycle', 'reconciliation', 'timeout', 'browser'].map((fail) => ({ fail })),
  ]) {
    const f = fixture(opts);
    await assert.rejects(f.run());
    if (opts.service !== 'run') assert.equal(f.calls.at(-1), 'stop');
  }
});

test('empty, omitted, duplicate, skipped, retried or unclean browser cases cannot pass', async () => {
  for (const change of [
    (tests) => tests.splice(0),
    (tests) => tests.pop(),
    (tests) => tests.push(tests[0]),
    (tests) => (tests[0].results[0].status = 'skipped'),
    (tests) => (tests[0].results[0].retry = 1),
    (tests) => tests[0].results.push(tests[0].results[0]),
    (tests) => (tests[0].results[0].annotations = []),
    (tests) => (tests[0].results[0].attachments = [{ body: 'private' }]),
    (tests) => (tests[0].title = 'secret must never be printed'),
  ]) {
    const f = fixture({ mutate: (tests, lane) => lane === 'browser' && change(tests) });
    await assert.rejects(f.run(), (error) => !error.message.includes('secret'));
    assert.equal(f.calls.at(-1), 'stop');
  }
});

test('missing API evidence, skipped cases, retries and short A20 probes fail', async () => {
  for (const [lane, change] of [
    ['lifecycle', (tests) => tests.shift()],
    ['reconciliation', (tests) => (tests[0].status = 'pending')],
    ['lifecycle', (tests) => (tests[0].invocations = 2)],
    ['timeout', (tests) => (tests[0].duration = 129999)],
  ]) {
    const f = fixture({ mutate: (tests, current) => current === lane && change(tests) });
    await assert.rejects(f.run());
    assert.equal(f.calls.at(-1), 'stop');
  }
});

test('reject stale or unredacted output in every lane', async () => {
  for (const lane of ['lifecycle', 'reconciliation', 'timeout', 'browser']) {
    for (const change of [
      (r) => (r.run = 'old'),
      (r) => (r.token = 'sensitive'),
      (r) => (r.cleanup = 'incomplete'),
    ]) {
      const f = fixture({ changeReport: (report, current) => current === lane && change(report) });
      await assert.rejects(f.run(), (error) => !error.message.includes('sensitive'));
      assert.equal(f.calls.at(-1), 'stop');
    }
  }
});
