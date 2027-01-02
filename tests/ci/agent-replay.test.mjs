import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { measureTrial } from '../../scripts/ci/pr-timings.mjs';
import {
  compareInventory,
  playwrightSelection,
  workflowSelections,
} from '../../scripts/ci/test-inventory.mjs';

// Reduced PR #447 exports. IDs, timestamps and job names are normalized.
test('web-only Actions replay excludes optional skips but requires every gate', () => {
  const sha = 'b'.repeat(40);
  const created_at = '2027-01-01T17:11:01Z';
  const web = {
    id: 1,
    name: 'web-gate',
    run_attempt: 2,
    conclusion: 'success',
    started_at: created_at,
    completed_at: '2027-01-01T17:11:31Z',
  };
  const api = {
    id: 2,
    name: 'api-gate',
    conclusion: 'skipped',
    started_at: null,
    completed_at: null,
  };
  const replay = (jobs) =>
    measureTrial({ sha, workflows: [{ head_sha: sha, created_at, jobs }] }, ['web-gate']);
  assert.equal(replay([api, web]).runnerSeconds, 30);
  assert.equal(replay([api, web]).failures, 0);
  assert.throws(() => replay([api]), /Incomplete/);
  assert.throws(() => replay([api, { ...web, conclusion: 'skipped' }]), /Incomplete/);
});

test('generated browser cases count only when the owning suite actually selects every ID', () => {
  const config = { rootDir: fileURLToPath(new URL('../../apps/web/tests/', import.meta.url)) };
  const file = 'fulfillment-recovery.spec.ts';
  const ids = ['A18.missing-services', 'A21.declined'];
  const source = { file: 'apps/web/tests/' + file, ids };
  const replay = (selected) => {
    const specs = selected.map((id) => ({ id, file: 'variants/financial-case.ts', line: 17 }));
    const files = playwrightSelection({ config, suites: [{ file, suites: [{ specs }] }] });
    // Compare two runtime inventories by scenario ID. Static source lines are
    // deliberately shared by every case registered through the helper.
    const runtime = files.map(({ file, ids }) => ({ file, ids }));
    return compareInventory(
      [source],
      [{ command: 'playwright test', events: ['pull_request'], files: runtime }],
    ).issues;
  };
  assert.deepEqual(replay(ids), []);
  assert.deepEqual(replay(ids.slice(0, 1)), [
    { kind: 'uncollected', file: source.file, ids: [ids[1]] },
  ]);
});

test('scheduled Actions replay retains security checks without claiming disabled service coverage', () => {
  const selections = workflowSelections(`on:
  pull_request:
  schedule:
jobs:
  detect-changes:
    outputs:
      api: \${{ github.event_name == 'schedule' && 'false' || steps.filter.outputs.api }}
  api-gate:
    if: needs.detect-changes.outputs.api == 'true'
    steps:
      - run: api-tests
  security:
    steps:
      - run: security-check`);
  assert.deepEqual(selections, [
    { commands: ['api-tests'], events: ['pull_request'] },
    { commands: ['security-check'], events: ['pull_request', 'schedule'] },
  ]);
});
