import assert from 'node:assert/strict';
import test from 'node:test';
import { protectedChanges, protectedScriptsChanged, relevant } from '../../scripts/ci/e2e-policy.mjs';
import { assertEndToEnd, scopedChecks } from '../../scripts/agents/e2e-completion.mjs';

test('journey selection, reporting and isolated runners are protected E2E inputs', () => {
  for (const path of [
    'scripts/ci/e2e-journeys.json',
    'scripts/ci/e2e-journeys.mjs',
    'scripts/ci/journey-reporter.cjs',
    'scripts/ci/quality-storage.mjs',
    'scripts/ci/run-quality.mjs',
    'tests/ci/e2e-journeys.test.mjs',
  ]) {
    assert.equal(relevant([path]), true, path);
    assert.deepEqual(protectedChanges(['M', path]), [path]);
    assert.deepEqual(protectedChanges(['D', path]), [path]);
  }
});

test('existing checkout and system commands require approval for changes and removal', () => {
  for (const key of ['test:checkout', 'test:system', 'test:checkout:smoke', 'test:system:chat']) {
    const original = { [key]: 'run suite' };
    assert.equal(protectedScriptsChanged(original, { [key]: 'skip' }), true);
    assert.equal(protectedScriptsChanged(original, {}), true);
    assert.equal(protectedScriptsChanged(original, { ...original, 'test:unit': 'run' }), false);
    assert.equal(protectedScriptsChanged({}, original), false);
  }
});

test('the exact PR run requires a passing chat system job on the candidate head', () => {
  const head = 'a'.repeat(40);
  const pr = { number: 7, base: { ref: 'main' }, head: { ref: 'feat/test-chat', sha: head } };
  const run = { id: 19, head_sha: head, event: 'pull_request', path: '.github/workflows/end-to-end.yml', pull_requests: [pr], status: 'completed', conclusion: 'success' };
  const job = name => ({ name, run_id: run.id, head_sha: head, status: 'completed', conclusion: 'success' });
  const others = ['e2e-policy', 'e2e-core', 'e2e-integration'].map(job);
  const chat = job('e2e-chat-system');
  const checks = jobs => scopedChecks(path => (path.includes('/jobs?') ? { jobs } : { workflow_runs: [run] }), pr);
  assert.doesNotThrow(() => assertEndToEnd(head, run, [...others, chat]));
  assert.equal(checks([...others, chat]).length, 4);
  for (const jobs of [others, [...others, { ...chat, head_sha: 'b'.repeat(40) }], [...others, { ...chat, conclusion: 'skipped' }]]) {
    assert.throws(() => assertEndToEnd(head, run, jobs), /e2e-chat-system/);
    assert.ok(checks(jobs).some(check => check?.conclusion !== 'success'));
  }
});

test('Booking service changes require E2E while documentation alone does not', () => {
  assert.equal(relevant(['docs/agents/workspace.md', 'context/testing.md']), false);
  for (const path of ['apps/api/src/main.ts', 'apps/web/app/page.tsx', 'apps/agent/src/agent/main.py', 'packages/shared/index.ts', 'uv.lock']) {
    assert.equal(relevant([path]), true, path);
  }
});

test('existing Booking journeys and runners require approval, standalone additions do not', () => {
  for (const path of ['apps/web/tests/booking.spec.ts', 'apps/api/test/flights.e2e-spec.ts', 'tests/smoke/smoke.test.mjs', 'scripts/ci/run-smoke-sanity.mjs', '.github/workflows/end-to-end.yml']) {
    assert.deepEqual(protectedChanges(['A', path]), []);
    for (const status of ['M', 'D']) assert.deepEqual(protectedChanges([status, path]), [path]);
  }
});
