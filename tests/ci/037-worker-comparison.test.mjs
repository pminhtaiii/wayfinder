import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(
  new URL('../../.github/workflows/end-to-end.yml', import.meta.url),
  'utf8',
);

test('only an opted-in same-repository PR adds a comparison after serial acceptance', () => {
  const serial = 'run: node scripts/ci/run-fulfillment-acceptance.mjs';
  const parallel = 'run: node scripts/ci/verify-fulfillment-workers.mjs';
  const step = workflow.slice(workflow.indexOf(serial) + serial.length);
  assert.ok(workflow.includes(serial) && step.includes(parallel));
  assert.match(
    step,
    /github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && contains\(github.event.pull_request.body, '\[verify-fulfillment-parallel\]'\)/,
  );
  assert.match(step, /PR_HEAD_SHA: \$\{\{ github.event.pull_request.head.sha \}\}/);
  assert.doesNotMatch(step, /continue-on-error/);
});

import { existsSync, writeFileSync } from 'node:fs';
import { planFulfillment, workerIdentity } from '../../scripts/ci/fulfillment-manifest.mjs';
import { compareWorkers } from '../../scripts/ci/verify-fulfillment-workers.mjs';

const revision = { sha: 'a'.repeat(40), runId: '163', attempt: 2 };
const manifest = planFulfillment({
  ...revision,
  decision: { conclusion: 'success', relevant: true },
  width: 2,
});

function fixture(change = () => 0) {
  const files = [];
  const active = new Set();
  const overlap = [];
  return {
    files,
    overlap,
    async launch(assignment, file) {
      files.push(file);
      const { lane, partition, variants } = assignment;
      active.add(lane + partition);
      if (active.size > 1) overlap.push([...active]);
      await new Promise((resolve) => setImmediate(resolve));
      active.delete(lane + partition);
      const identity = workerIdentity(manifest, assignment);
      const cases = variants.map((variant) => ({ variant, status: 'passed', retry: 0 }));
      const receipt = {
        identity,
        exit: 0,
        teardown: 'complete',
        evidence: { run: identity.run, cleanup: 'complete', cases },
      };
      const code = change(receipt);
      writeFileSync(file, JSON.stringify(receipt), { flag: 'wx' });
      return code;
    },
    async probe(startPeer) {
      return startPeer();
    },
  };
}

test('both browser partitions overlap, bounded API lanes cover all cases and receipts disappear', async () => {
  const runtime = fixture();
  assert.equal(await compareWorkers(revision, runtime), 56);
  assert.equal(runtime.files.length, 5);
  assert.deepEqual(runtime.overlap, [
    ['browser0', 'browser1'],
    ['lifecycle0', 'reconciliation0'],
  ]);
  assert.ok(runtime.files.every((file) => !existsSync(file)));
});

test('a nonzero process exit defeats a complete receipt and zero cannot excuse a missing case', async () => {
  for (const change of [
    () => 1,
    (receipt) => {
      receipt.evidence.cases.pop();
      return 0;
    },
  ]) {
    const runtime = fixture(change);
    await assert.rejects(compareWorkers(revision, runtime));
    assert.ok(runtime.files.every((file) => !existsSync(file)));
  }
});

test('a failed interruption check rejects the comparison and cleans receipts', async () => {
  const runtime = fixture();
  runtime.probe = async (startPeer) => {
    await startPeer();
    throw Error('leak');
  };
  await assert.rejects(compareWorkers(revision, runtime), /leak/);
  assert.equal(runtime.files.length, 5);
  assert.ok(runtime.files.every((file) => !existsSync(file)));
});
import { EventEmitter } from 'node:events';
import { runComparison } from '../../scripts/ci/verify-fulfillment-workers.mjs';

for (const event of ['SIGINT', 'SIGTERM']) {
  test(event + ' stops the in-process probe and waits for peer cleanup', async () => {
    const emitter = new EventEmitter();
    const runtime = fixture();
    const launch = runtime.launch;
    const cleaned = [];
    runtime.launch = async (assignment, file, policy, signal) => {
      if (assignment.lane !== 'timeout') return launch(assignment, file);
      await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
      await new Promise((done) => setImmediate(done));
      cleaned.push('peer');
      throw signal.reason;
    };
    runtime.probe = async (startPeer, policy, signal) => {
      const peer = startPeer();
      emitter.emit(event);
      assert.ok(signal.aborted);
      cleaned.push('probe');
      await peer;
    };
    await assert.rejects(runComparison(revision, runtime, emitter), { name: 'AbortError' });
    assert.deepEqual(cleaned, ['probe', 'peer']);
    assert.equal(emitter.listenerCount(event), 0);
    assert.ok(runtime.files.every((file) => !existsSync(file)));
  });
}
test('termination during normal comparison waits for both partitions and starts no later lanes', async () => {
  const events = new EventEmitter();
  const active = [];
  const cleaned = [];
  const runtime = fixture();
  runtime.launch = async (assignment, file, policy, signal) => {
    active.push(assignment.lane);
    await new Promise((done) => {
      signal.addEventListener('abort', done, { once: true });
      if (active.length === 2) events.emit('SIGTERM');
    });
    await new Promise((done) => setImmediate(done));
    cleaned.push(assignment.partition);
    throw signal.reason;
  };
  await assert.rejects(runComparison(revision, runtime, events), { name: 'AbortError' });
  assert.deepEqual(active, ['browser', 'browser']);
  assert.deepEqual(cleaned.sort(), [0, 1]);
});
