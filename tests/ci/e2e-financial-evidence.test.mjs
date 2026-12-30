import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { requiredVariants, verifyEvidence } from '../../scripts/ci/fulfillment-evidence.mjs';

const run = 'current';

test('relevant CI runs the controlled gate after building both applications', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/end-to-end.yml', import.meta.url),
    'utf8',
  );
  const job = workflow.split('  e2e-fulfillment:')[1].split(/\n  [\w-]+:/)[0];
  assert.match(job, /if: needs.e2e-policy.outputs.relevant == 'true'/);
  const gate = job.indexOf('run: node scripts/ci/run-fulfillment-acceptance.mjs');
  for (const app of ['@api/backend', '@web/frontend']) {
    const build = job.indexOf('pnpm --filter ' + app + ' build');
    assert.ok(build >= 0 && build < gate);
  }
  assert.doesNotMatch(job, /continue-on-error|sandbox/);
});
const clean = () => ({
  run,
  cleanup: 'complete',
  cases: requiredVariants.map((variant) => ({ variant, status: 'passed', retry: 0 })),
});

test('only a complete current controlled run can pass', () => {
  assert.ok(requiredVariants.includes('A01.confirmed'));
  assert.ok(requiredVariants.includes('A03.created-lost'));
  assert.ok(requiredVariants.includes('A05.committed-lost'));
  assert.ok(requiredVariants.includes('A21.declined'));
  assert.equal(verifyEvidence(run, clean(), 0), requiredVariants.length);
  for (const variant of requiredVariants) {
    const result = clean();
    result.cases = result.cases.filter((entry) => entry.variant !== variant);
    assert.throws(() => verifyEvidence(run, result, 0), /selection/);
  }
});

test('empty, duplicate, stale, retried and unsafe evidence fails closed', () => {
  for (const change of [
    (r) => {
      r.cases = [];
    },
    (r) => {
      r.cases[1] = r.cases[0];
    },
    (r) => {
      r.run = 'previous';
    },
    (r) => {
      r.cleanup = 'failed';
    },
    (r) => {
      r.cases[0].retry = 1;
    },
    (r) => {
      r.cases[0].status = 'skipped';
    },
    (r) => {
      r.cases[0].status = 'failed';
    },
    (r) => {
      r.cases[0].details = 'unsafe';
    },
    (r) => {
      r.logs = 'unsafe';
    },
  ]) {
    const result = clean();
    change(result);
    assert.throws(() => verifyEvidence(run, result, 0), /Invalid controlled/);
  }
  for (const code of [null, 1]) assert.throws(() => verifyEvidence(run, clean(), code));
});
