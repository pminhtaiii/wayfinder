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
