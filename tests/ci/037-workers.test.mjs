import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { planFulfillment, verifyFulfillment } from '../../scripts/ci/fulfillment-manifest.mjs';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';
import { runWorker } from '../../scripts/ci/fulfillment-worker.mjs';

const options = {
  sha: 'b'.repeat(40),
  runId: '47',
  attempt: 1,
  decision: { conclusion: 'success', relevant: true },
  width: 2,
};

function controlled(index, inspect) {
  const id = String(index).padStart(64, '0');
  let running = false;
  return {
    exists: () => true,
    readConfig: () => ({ testTimeout: 180000 }),
    active: () => running,
    docker(op, ...args) {
      if (op === 'ps') return '';
      if (op === 'run') {
        assert.ok(args.includes('127.0.0.1::5432'));
        running = true;
        return id;
      }
      assert.equal(op === 'exec' ? args[2] : args[0], id);
      if (op === 'port') return '127.0.0.1:' + (8000 + index);
      if (op === 'exec') return '1';
      assert.equal(op, 'stop');
      running = false;
      return id;
    },
    async launch(lane, args, { env, signal }) {
      const variants = JSON.parse(env.FULFILLMENT_VARIANTS);
      assert.ok(running);
      assert.equal(env.STRIPE_SECRET_KEY, undefined);
      assert.equal(env.DUFFEL_ACCESS_TOKEN, undefined);
      assert.match(env.NODE_OPTIONS, /node-network-guard/);
      const cases = variants.map((variant) => ({ variant, status: 'passed', retry: 0 }));
      const report = { run: env.FULFILLMENT_ACCEPTANCE_RUN, cleanup: 'complete', cases };
      await inspect({ lane, args, env, signal, report });
      writeFileSync(env.FULFILLMENT_EVIDENCE, JSON.stringify(report), { flag: 'wx' });
      return 0;
    },
  };
}

test('two browser partitions own separate services and match the complete three API lanes', async () => {
  const manifest = planFulfillment(options);
  const databases = new Set();
  const directories = new Set();
  const selected = [];
  const receipts = [];
  const runtimes = [];
  let release;
  const both = new Promise((resolve) => {
    release = resolve;
  });
  async function execute({ lane, partition }, index) {
    const runtime = controlled(index, async ({ env, args }) => {
      databases.add(new URL(env.DATABASE_URL).port);
      directories.add(dirname(env.FULFILLMENT_EVIDENCE));
      if (lane === 'browser') {
        const grep = new RegExp(args[args.indexOf('--grep') + 1]);
        const matches = requiredVariants.filter((id) => grep.test('spec.ts [' + id + '] traveler'));
        assert.deepEqual(matches.sort(), JSON.parse(env.FULFILLMENT_VARIANTS).sort());
        selected.push(...matches);
        if (selected.length === 56) release();
        await both;
      } else {
        assert.ok(args.includes('--runInBand'));
      }
    });
    runtimes.push(runtime);
    receipts.push(await runWorker({ ...options, lane, partition }, runtime));
  }
  const api = manifest.assignments.filter((a) => a.lane !== 'browser');
  const browser = manifest.assignments.filter((a) => a.lane === 'browser');
  for (const [i, item] of api.entries()) await execute(item, i);
  await Promise.all(browser.map((item, i) => execute(item, i + api.length)));
  assert.equal(databases.size, 5);
  assert.equal(directories.size, 5);
  assert.ok([...directories].every((path) => !existsSync(path)));
  assert.ok(runtimes.every((runtime) => !runtime.active()));
  assert.deepEqual(selected.sort(), [...requiredVariants].sort());
  const jobs = receipts.map(({ identity }) => ({ identity, conclusion: 'success' }));
  assert.equal(verifyFulfillment(options, { manifest, jobs, receipts }), 56);
});

test('aborting one active partition cleans up only that partition, even after a zero exit', async () => {
  const stop = new AbortController();
  const states = [];
  const gates = [];
  const entered = [];
  function start(partition, signal) {
    let mark;
    entered.push(
      new Promise((resolve) => {
        mark = resolve;
      }),
    );
    const runtime = controlled(partition, async ({ env }) => {
      const directory = dirname(env.FULFILLMENT_EVIDENCE);
      assert.equal(env.TMPDIR, directory);
      assert.equal(env.TEMP, directory);
      assert.equal(env.TMP, directory);
      const profile = mkdtempSync(join(env.TMPDIR, 'playwright_chromiumdev_profile-'));
      states[partition] = { directory, runtime, profile };
      mark();
      await new Promise((resolve) => {
        gates[partition] = resolve;
      });
    });
    return runWorker({ ...options, lane: 'browser', partition }, { ...runtime, signal });
  }
  const first = start(0, stop.signal);
  const second = start(1);
  await Promise.all(entered);
  stop.abort();
  gates[0]();
  try {
    await assert.rejects(first, { name: 'AbortError' });
    assert.equal(states[0].runtime.active(), false);
    assert.equal(existsSync(states[0].profile), false);
    assert.equal(existsSync(states[1].profile), true);
    assert.equal(existsSync(states[0].directory), false);
    assert.equal(states[1].runtime.active(), true);
    assert.equal(existsSync(states[1].directory), true);
  } finally {
    gates[1]();
    assert.equal((await second).identity.partition, 1);
    assert.equal(existsSync(states[1].directory), false);
  }
});

test('invalid widths or assignments refuse before allocating a database', async () => {
  for (const change of [
    { width: 3 },
    { partition: 2 },
    { lane: 'other' },
    { lane: 'timeout', partition: 1 },
  ]) {
    const runtime = controlled(1, () => assert.fail('unexpected launch'));
    runtime.docker = () => assert.fail('unexpected database');
    await assert.rejects(
      runWorker({ ...options, lane: 'browser', partition: 0, ...change }, runtime),
      /Invalid fulfillment|Unassigned/,
    );
  }
});

test('a zero exit cannot excuse missing results or failed database teardown', async () => {
  for (const failure of ['omission', 'cleanup']) {
    const runtime = controlled(1, ({ report }) => {
      if (failure === 'omission') report.cases.pop();
    });
    const docker = runtime.docker;
    runtime.docker = (...args) => {
      const result = docker(...args);
      return failure === 'cleanup' && args[0] === 'stop' ? '' : result;
    };
    await assert.rejects(
      runWorker({ ...options, lane: 'browser', partition: 0 }, runtime),
      /evidence|cleanup/,
    );
    assert.equal(runtime.active(), false);
  }
});

test('selected workers load the loopback guard before any provider access', async () => {
  const runtime = controlled(1, ({ env }) => {
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const assert = require('node:assert/strict');
      for (const provider of ['supplier.invalid', 'payments.invalid']) {
        assert.throws(() => fetch('https://' + provider), { code: 'ERR_CI_NETWORK_BLOCKED' });
      }
    `,
      ],
      { env, windowsHide: true, timeout: 30000 },
    );
    assert.equal(probe.status, 0);
  });
  await runWorker({ ...options, lane: 'timeout', partition: 0 }, runtime);
});

test('interrupt reclaims only Redis owned by the execution and successful leaks still fail', async () => {
  const labels = new Set();
  for (const scenario of ['abort', 'leak', 'foreign', 'other worker', 'stuck']) {
    const controller = new AbortController();
    const redis = 'a'.repeat(64);
    let token;
    let removed = false;
    let verified = false;
    const runtime = controlled(1, ({ env }) => {
      token = env.FULFILLMENT_WORKER_ID;
      assert.match(token, /^[a-f0-9]{32}$/);
      labels.add(token);
      if (scenario === 'abort') controller.abort();
    });
    const postgres = runtime.docker;
    runtime.signal = controller.signal;
    runtime.docker = (op, ...args) => {
      if (op === 'ps') {
        assert.ok(args.includes('label=com.booking.fulfillment-harness.worker=' + token));
        if (removed) verified = true;
        return removed && scenario !== 'stuck' ? '' : redis;
      }
      if (op === 'inspect') {
        assert.equal(args.at(-1), redis);
        return JSON.stringify({
          'com.booking.fulfillment-harness.worker': scenario === 'other worker' ? 'other' : token,
          'com.booking.fulfillment-harness.owner':
            scenario === 'foreign' ? 'peer' : 'fulfillment-harness-driver',
        });
      }
      if (op === 'rm') {
        assert.deepEqual(args, ['--force', redis]);
        removed = true;
        return redis;
      }
      return postgres(op, ...args);
    };
    const expected = {
      abort: /abort/i,
      leak: /leak/,
      foreign: /ownership/,
      'other worker': /ownership/,
      stuck: /cleanup/,
    };
    await assert.rejects(
      runWorker({ ...options, lane: 'browser', partition: 0 }, runtime),
      expected[scenario],
    );
    assert.equal(runtime.active(), false);
    assert.equal(removed, !['foreign', 'other worker'].includes(scenario));
    assert.equal(verified, removed);
  }
  assert.equal(labels.size, 5);
});
