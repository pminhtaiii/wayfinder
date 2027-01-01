import assert from 'node:assert/strict';
import test from 'node:test';
import * as timings from '../../scripts/ci/pr-timings.mjs';

const sha = 'a'.repeat(40);
function job(id, name, started_at, completed_at) {
  return { id, name, started_at, completed_at, conclusion: 'success', run_attempt: 1 };
}

test('PR 445 fulfillment took 928s, with queue delay and overlapping work counted separately', () => {
  // Actions job 164476918215. The second job and queue are synthetic.
  const trial = {
    sha,
    workflows: [
      {
        head_sha: sha,
        created_at: '2027-01-01T08:45:23Z',
        jobs: [
          job(164476918215, 'fulfillment', '2027-01-01T08:45:33Z', '2027-01-01T09:01:01Z'),
          job(2, 'lint', '2027-01-01T08:46:00Z', '2027-01-01T08:47:00Z'),
        ],
      },
    ],
  };
  const metrics = timings.measureTrial(trial, ['fulfillment', 'lint']);
  assert.equal(metrics.elapsedSeconds, 938);
  assert.equal(metrics.queueSeconds, 10);
  assert.equal(metrics.runnerMinutes, 988 / 60);
  assert.equal(metrics.longestJobSeconds, 928);
});

const at = (seconds) => new Date(Date.UTC(2027, 0, 1) + seconds * 1000).toISOString();
const requiredNames = ['fulfillment', 'lint'];
function trial(index, width, elapsed) {
  const commit = 'abc'[index % 3].repeat(40);
  const id = index * 100 + width * 10;
  return {
    sha: commit,
    width,
    event: 'pull_request',
    suites: ['browser', 'api'],
    runner: 'linux',
    cache: 'warm',
    cleanupPassed: true,
    workflows: [
      {
        head_sha: commit,
        created_at: at(0),
        jobs: [job(id, 'fulfillment', at(10), at(elapsed)), job(id + 1, 'lint', at(20), at(80))],
      },
    ],
  };
}

function sample(count = 20) {
  return {
    mode: 'observed',
    width: 2,
    requiredNames,
    pairs: Array.from({ length: count }, (_, index) => ({
      serial: trial(index, 1, 600),
      candidate: trial(index, 2, index < 10 ? 360 : index < 19 ? 400 : 600),
    })),
  };
}

test('a screen cannot authorize rollout, 20 matched pairs use nearest ranks and mean compute', () => {
  assert.equal(timings.compareTimings(sample(1)).decision, 'insufficient-data');
  const report = timings.compareTimings(sample());
  assert.equal(report.decision, 'pass');
  assert.equal(report.candidate.medianSeconds, 360);
  assert.equal(report.candidate.p95Seconds, 400);
  assert.equal(report.candidate.meanRunnerMinutes, 440 / 60);
  assert.equal(report.commits, 3);
});

test('model aligns equivalent workflows from a different day, observation preserves gaps', () => {
  const input = sample();
  for (const { serial, candidate } of input.pairs) {
    for (const row of [serial, candidate]) {
      const [run] = row.workflows;
      const lint = run.jobs.pop();
      row.workflows.push({
        head_sha: row.sha,
        created_at: at(86400),
        jobs: [job(lint.id, 'lint', at(86420), at(86480))],
      });
    }
  }
  assert.equal(timings.compareTimings(input).candidate.medianSeconds, 86480);
  input.mode = 'modeled';
  input.benchmarkNames = ['fulfillment'];
  const report = timings.compareTimings(input);
  assert.equal(report.mode, 'modeled');
  assert.equal(report.candidate.medianSeconds, 360);
  assert.equal(report.candidate.meanRunnerMinutes, 440 / 60);
});

test('cancelled first attempt incurs compute, a successful retry still holds', () => {
  const input = sample();
  const jobs = input.pairs[0].candidate.workflows[0].jobs;
  jobs[0].conclusion = 'cancelled';
  jobs.push({ ...job(9999, 'fulfillment', at(370), at(430)), run_attempt: 2 });
  const report = timings.compareTimings(input);
  assert.equal(report.candidate.cancellations, 1);
  assert.equal(report.candidate.retries, 1);
  assert.equal(report.candidate.meanRunnerMinutes, 443 / 60);
  assert.equal(report.decision, 'hold');
});

test('refuse absent or incomparable evidence, including reused runs', () => {
  for (const corrupt of [
    (row) => row.workflows[0].jobs.pop(),
    (row) => delete row.workflows[0].jobs[0].started_at,
    (row) => (row.workflows[0].jobs[0].completed_at = at(2)),
    (row) => (row.sha = 'f'.repeat(40)),
    (row) => (row.workflows[0].head_sha = 'f'.repeat(40)),
    (row) => (row.event = 'push'),
    (row) => (row.cache = 'cold'),
    (row) => (row.runner = 'windows'),
    (row) => (row.width = 4),
    (row) => delete row.cleanupPassed,
  ]) {
    const input = sample();
    corrupt(input.pairs[0].candidate);
    assert.equal(timings.compareTimings(input).decision, 'insufficient-data');
  }
  const input = sample();
  input.pairs[0] = input.pairs[1];
  assert.equal(timings.compareTimings(input).decision, 'insufficient-data');
  assert.equal(timings.compareTimings(sample(0)).decision, 'insufficient-data');
});

test('hold on mismatch, failure, cleanup, cost, slow median or p95', () => {
  for (const change of [
    (row) => row.suites.pop(),
    (row) => (row.workflows[0].jobs[0].conclusion = 'failure'),
    (row) => (row.cleanupPassed = false),
    (row) => row.workflows[0].jobs.push(job(99999, 'extra', at(0), at(5000))),
    (row) => (row.workflows[0].jobs[0].completed_at = at(361)),
  ]) {
    const input = sample();
    change(input.pairs[0].candidate);
    assert.equal(timings.compareTimings(input).decision, 'hold');
  }
  const input = sample();
  input.pairs[18].candidate.workflows[0].jobs[0].completed_at = at(541);
  assert.equal(timings.compareTimings(input).decision, 'hold');
});

test('separate superseded compute without exposing raw export fields', () => {
  const input = sample();
  const old = trial(30, 2, 70);
  old.workflows[0].jobs[0].conclusion = 'cancelled';
  old.workflows[0].jobs[0].note = 'private-detail';
  input.superseded = [old];
  const report = timings.compareTimings(input);
  assert.equal(report.superseded.runnerMinutes, 2);
  assert.equal(report.superseded.cancellations, 1);
  assert.equal(report.decision, 'pass');
  assert.ok(!JSON.stringify(report).includes('private-detail'));
});

test('modeled PRs can reuse the same supplemental runtime jobs, never the benchmark jobs', () => {
  const input = sample();
  input.mode = 'modeled';
  input.benchmarkNames = ['fulfillment'];
  for (const { serial, candidate } of input.pairs) {
    for (const row of [serial, candidate]) {
      row.workflows[0].jobs.pop();
      row.workflows.push({
        supplemental: true,
        head_sha: row.sha,
        created_at: at(5000),
        jobs: [job(10000 + serial.workflows[0].jobs[0].id, 'lint', at(5020), at(5080))],
      });
    }
  }
  assert.equal(timings.compareTimings(input).decision, 'pass');
  input.pairs[1].candidate.workflows[0] = input.pairs[1].serial.workflows[0];
  assert.equal(timings.compareTimings(input).decision, 'insufficient-data');
});

test('reported dependency delays are separate from the initial queue and runner execution', () => {
  const row = trial(1, 2, 360);
  row.workflows[0].jobs[0].needs = [121];
  row.workflows[0].jobs[0].started_at = at(90);
  const metrics = timings.measureTrial(row, requiredNames);
  assert.equal(metrics.queueSeconds, 20);
  assert.equal(metrics.dependencyWaitSeconds, 80);
  assert.equal(metrics.runnerMinutes, 330 / 60);
});

test('modeled reports require a policy benchmark', () => {
  const input = sample();
  input.mode = 'modeled';
  for (const benchmarkNames of [undefined, [], ['absent'], ['fulfillment', 'fulfillment']]) {
    assert.equal(
      timings.compareTimings({ ...input, benchmarkNames }).decision,
      'insufficient-data',
    );
  }
});
test('reject shared fulfillment even with unique lint', () => {
  const input = sample();
  input.mode = 'modeled';
  input.benchmarkNames = ['fulfillment'];
  for (const { serial, candidate } of input.pairs) {
    for (const row of [serial, candidate]) {
      const run = row.workflows[0];
      const fulfillment = run.jobs.shift();
      fulfillment.id = 30000 + row.sha.charCodeAt(0) * 10 + row.width;
      fulfillment.completed_at = at(row.width === 1 ? 600 : 360);
      row.workflows.push({ ...run, supplemental: true, jobs: [fulfillment] });
    }
  }
  assert.equal(timings.compareTimings(input).decision, 'insufficient-data');
});

test('unselected skips consume no runner, queue or dependency time', () => {
  const input = sample();
  const expected = timings.compareTimings(input);
  for (const { candidate } of input.pairs) {
    const jobs = candidate.workflows[0].jobs;
    const id = jobs[0].id + 2;
    jobs.push(
      { ...job(id, 'agent-gate', at(0), at(90)), conclusion: 'skipped', run_attempt: 2 },
      { ...job(id + 1, 'agent-tests', null, null), conclusion: 'skipped' },
    );
    jobs[0].needs = [id, id + 1];
  }
  const actual = timings.compareTimings(input);
  assert.equal(actual.decision, 'pass');
  assert.deepEqual(actual.candidate, { ...expected.candidate, meanDependencyWaitSeconds: 0 });
});

test('required skips and failed optional jobs cannot approve a rollout', () => {
  const input = sample();
  const jobs = input.pairs[0].candidate.workflows[0].jobs;
  jobs[0].conclusion = 'skipped';
  assert.notEqual(timings.compareTimings(input).decision, 'pass');
  jobs[0].conclusion = 'success';
  for (const conclusion of ['failure', 'cancelled']) {
    jobs[2] = { ...job(5000, 'agent-gate', at(0), at(5)), conclusion };
    assert.equal(timings.compareTimings(input).decision, 'hold');
  }
});

test('superseded runs count actual work only, even when every job was skipped', () => {
  const input = sample();
  const old = trial(30, 2, 70);
  old.workflows[0].jobs[0].conclusion = 'cancelled';
  old.workflows[0].jobs[1] = { ...job(3001, 'agent-tests', null, null), conclusion: 'skipped' };
  const skipped = trial(31, 2, 70);
  for (const task of skipped.workflows[0].jobs) task.conclusion = 'skipped';
  input.superseded = [old, skipped];
  assert.deepEqual(timings.compareTimings(input).superseded, {
    count: 2,
    runnerMinutes: 1,
    cancellations: 1,
    failures: 0,
    retries: 0,
  });
});
