import test from 'node:test';
import assert from 'node:assert/strict';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';
import * as gate from '../../scripts/ci/fulfillment-manifest.mjs';

const policy = {
  sha: 'a'.repeat(40),
  runId: '124',
  attempt: 2,
  width: 2,
  decision: { conclusion: 'success', relevant: true },
};
const expectedApi = {
  lifecycle: requiredVariants.filter((id) => /^A(0[1-9]|21)\./.test(id)),
  reconciliation: requiredVariants.filter((id) => /^A1[0-5]\./.test(id)),
  timeout: ['A20'],
};

test('each width retains the reviewed API suites and covers all 56 browser cases exactly once', () => {
  for (const width of [1, 2, 4]) {
    const options = { ...policy, width };
    const manifest = gate.planFulfillment(options);
    assert.deepEqual(gate.planFulfillment(options), manifest);
    const browser = manifest.assignments.filter((a) => a.lane === 'browser');
    assert.equal(browser.length, width);
    assert.equal(manifest.assignments.length, width + 3);
    assert.equal(requiredVariants.length, 56);
    assert.deepEqual(browser.flatMap((a) => a.variants).sort(), [...requiredVariants].sort());
    assert.deepEqual(
      browser.map((a) => a.variants.length),
      Array(width).fill(56 / width),
    );
    for (const [lane, ids] of Object.entries(expectedApi)) {
      assert.deepEqual(manifest.assignments.find((a) => a.lane === lane).variants, ids);
    }
  }
});

test('slow tasks start first and coupled steps stay in order on one partition', () => {
  const pair = ['A03.no-create-lost', 'A03.created-lost'];
  const options = {
    ...policy,
    durations: { 'A21.declined': 200, [pair[0]]: 70 },
    together: [pair],
  };
  const browser = gate.planFulfillment(options).assignments.filter((a) => a.lane === 'browser');
  assert.deepEqual(browser[0].variants, ['A21.declined']);
  assert.deepEqual(browser[1].variants.slice(0, 3), [...pair, 'A01.confirmed']);
  assert.throws(() => gate.planFulfillment({ ...policy, together: [pair, pair] }));
});

function sample(options = policy) {
  const manifest = gate.planFulfillment(options);
  const jobs = [];
  const receipts = [];
  for (const assignment of manifest.assignments) {
    const identity = gate.workerIdentity(manifest, assignment);
    jobs.push({ identity: { ...identity }, conclusion: 'success' });
    receipts.push({
      identity,
      exit: 0,
      teardown: 'complete',
      evidence: {
        run: identity.run,
        cleanup: 'complete',
        cases: assignment.variants.map((variant) => ({ variant, status: 'passed', retry: 0 })),
      },
    });
  }
  return { manifest, jobs, receipts };
}

test('complete independent jobs and reporter evidence may arrive in any order', () => {
  for (const width of [1, 2, 4]) {
    const options = { ...policy, width };
    const input = sample(options);
    input.jobs.reverse();
    input.receipts.push(input.receipts.shift());
    assert.equal(gate.verifyFulfillment(options, input), 56);
  }
});

test('serial reporter files and partitioned evidence agree on equivalent outcomes', () => {
  const serialPolicy = { ...policy, width: 1 };
  const run = 'serial-run';
  for (const damage of [
    undefined,
    (file) => {
      file.run = 'stale';
    },
    (file) => {
      file.cleanup = 'failed';
    },
    (file) => {
      file.cases[0].retry = 1;
    },
    (file) => {
      file.cases[0].status = 'skipped';
    },
    (file) => {
      file.cases.pop();
    },
    (file) => {
      file.cases[0].details = 'private';
    },
  ]) {
    const combined = sample();
    const serial = sample(serialPolicy);
    for (const receipt of serial.receipts) receipt.evidence.run = run;
    const checkSerial = () => gate.verifySerial(serialPolicy, serial, run);
    const checkCombined = () => gate.verifyFulfillment(policy, combined);
    if (damage) {
      damage(serial.receipts.at(-1).evidence);
      damage(combined.receipts.at(-1).evidence);
      assert.throws(checkSerial, /Invalid/);
      assert.throws(checkCombined, /Invalid/);
    } else {
      assert.equal(checkSerial(), 56);
      assert.equal(checkCombined(), 56);
    }
  }
});
test('only a successful explicit irrelevant decision permits an empty run', () => {
  const irrelevant = { ...policy, decision: { conclusion: 'success', relevant: false } };
  const empty = sample(irrelevant);
  assert.equal(gate.verifyFulfillment(irrelevant, empty), 0);
  assert.throws(() => gate.verifyFulfillment(policy, empty));
  assert.throws(() => gate.verifyFulfillment(irrelevant, sample()));
  for (const decision of [
    undefined,
    {},
    { conclusion: 'failure', relevant: false },
    { conclusion: 'success', relevant: 'false' },
  ]) {
    assert.throws(() => gate.verifyFulfillment({ ...policy, decision }, empty));
  }
});

test('stale run context or changed assignments invalidate both scheduler and worker evidence', () => {
  for (const [key, value] of Object.entries({
    sha: 'b'.repeat(40),
    attempt: 1,
    runId: '125',
    version: 2,
    lane: 'unknown',
    partition: 99,
    inventoryDigest: '0'.repeat(64),
    run: 'stale',
  })) {
    for (const source of ['jobs', 'receipts']) {
      const input = sample();
      input[source][0].identity[key] = value;
      assert.throws(() => gate.verifyFulfillment(policy, input), /Invalid/);
    }
  }
  const prior = sample({ ...policy, attempt: 1 });
  assert.throws(() => gate.verifyFulfillment(policy, prior), /Invalid/);
  const fresh = sample();
  fresh.manifest.assignments.pop();
  fresh.jobs.pop();
  fresh.receipts.pop();
  assert.throws(() => gate.verifyFulfillment(policy, fresh), /Invalid/);
  assert.throws(() => gate.verifySerial(policy, sample(), 'serial-run'), /Invalid/);
});

test('rejects malformed, unsuccessful and duplicate reports even when workers return zero', () => {
  for (const damage of [
    ({ jobs }) => jobs.pop(),
    ({ jobs }) => {
      jobs[1] = jobs[0];
    },
    ({ jobs }) => {
      jobs[1].conclusion = 'cancelled';
    },
    ({ jobs }) => {
      jobs[1].conclusion = 'skipped';
    },
    ({ jobs }) => {
      jobs[1].conclusion = 'failure';
    },
    ({ receipts }) => receipts.pop(),
    ({ receipts }) => receipts.push(receipts[0]),
    ({ receipts }) => {
      receipts[1] = receipts[0];
    },
    ({ receipts }) => {
      receipts[1].exit = 1;
    },
    ({ receipts }) => {
      receipts[1].teardown = 'failed';
    },
    ({ receipts }) => {
      receipts[1].evidence.cleanup = 'failed';
    },
    ({ receipts }) => {
      receipts[1].evidence.cases.reverse();
    },
    ({ receipts }) => {
      receipts[2].evidence.cases = [];
    },
    ({ receipts }) => {
      receipts[2].evidence.cases[0].retry = 1;
    },
    ({ receipts }) => {
      receipts[2].evidence.cases[0].status = 'failed';
    },
    ({ receipts }) => {
      delete receipts[3].evidence;
    },
    ({ receipts }) => {
      receipts[3].logs = 'private';
    },
    ({ receipts }) => {
      receipts[3].evidence = 'FULFILLMENT A01.confirmed passed';
    },
    ({ receipts }) => {
      receipts[3].evidence.cases = null;
    },
    ({ receipts }) => {
      receipts[3].evidence.cases[0].variant = 'unexpected';
    },
    ({ receipts }) => {
      receipts[3].evidence.cases[0].status = 'cancelled';
    },
    ({ receipts }) => {
      receipts[3].evidence.cases[1] = receipts[3].evidence.cases[0];
    },
    ({ receipts }) => {
      receipts[4].evidence.cases[0] = receipts[3].evidence.cases[0];
    },
    ({ receipts }) => {
      const left = receipts[3].evidence.cases;
      const right = receipts[4].evidence.cases;
      [left[0], right[0]] = [right[0], left[0]];
    },
  ]) {
    const input = sample();
    damage(input);
    assert.throws(() => gate.verifyFulfillment(policy, input), /Invalid/, damage.toString());
  }
});
