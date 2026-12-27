import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ACTIVE_POLICY_ID, CHECK_JOBS, GITHUB_ACTIONS_APP_ID, POLICIES } from '../../scripts/ci/required-checks.mjs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

test('every required GitHub check exists in Booking workflows and the branch protection template', () => {
  const { checks } = JSON.parse(read('.github/branch-protection.json')).required_status_checks;
  const required = POLICIES[ACTIVE_POLICY_ID].required;
  assert.deepEqual(checks, required.map(context => ({ context, app_id: GITHUB_ACTIONS_APP_ID })));
  for (const name of required) {
    const { workflow, job } = CHECK_JOBS[name];
    assert.equal(job, name);
    assert.ok(read(workflow).includes('\n  ' + job + ':\n'), name);
  }
});
