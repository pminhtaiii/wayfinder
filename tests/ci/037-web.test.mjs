import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateCiStatus, SERVICE_CHAINS } from '../../scripts/ci/evaluate-ci-status.mjs';
import { inventory } from '../../scripts/ci/test-inventory.mjs';

const root = new URL('../../', import.meta.url);
const read = (file) => readFileSync(new URL(file, root), 'utf8');
const { scripts } = JSON.parse(read('apps/web/package.json'));
const command = 'pnpm --filter @web/frontend test:unit';

test('web units cover the Node files outside compatibility and routes exactly once', () => {
  const files = execFileSync('git', ['grep', '-lz', 'node:test', '--', '*.ts', '*.mts'], {
    cwd: new URL('apps/web/', root),
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const compatibility = scripts['test:compatibility'].split(' ').slice(2);
  const missing = files.filter(
    (file) =>
      !file.startsWith('app/') &&
      file !== 'tests/payment-actions.unit.ts' &&
      !compatibility.includes(file),
  );
  assert.ok(missing.includes('lib/auth-session.spec.ts'));
  assert.ok(missing.includes('lib/chatStream.spec.ts'));
  assert.match(scripts['test:unit'], /^tsx --test /);
  assert.deepEqual(scripts['test:unit'].split(' ').slice(2).sort(), missing.sort());
  const assigned = inventory().tests.filter(({ selections }) =>
    selections.some((row) => row.command === command && row.events.includes('pull_request')),
  );
  assert.deepEqual(
    assigned.map(({ file }) => file).sort(),
    missing.map((file) => 'apps/web/' + file),
  );
});

test('a failed web unit step blocks ci-status while unrelated changes skip the gate', () => {
  const workflow = read('.github/workflows/runtime-checks.yml');
  const gate = workflow.split('\n  web-gate:')[1].split(/\n  [\w-]+:/)[0];
  assert.match(gate, /if: \$\{\{ needs\.detect-changes\.outputs\.web == 'true' \}\}/);
  assert.doesNotMatch(gate, /continue-on-error:/);
  const steps = gate.split('      - name:').filter((step) => step.includes(command));
  assert.equal(steps.length, 1);
  assert.ok(steps[0].split('\n').some((line) => line.trim() === 'run: ' + command));
  assert.doesNotMatch(steps[0], /\bif:/);
  assert.match(steps[0], /node-network-guard\.cjs/);

  const results = { 'detect-changes': 'success', 'smoke-and-sanity': 'skipped' };
  for (const [service, jobs] of Object.entries(SERVICE_CHAINS)) {
    results[service] = 'false';
    for (const job of jobs) results[job] = 'skipped';
  }
  assert.equal(evaluateCiStatus(results).passed, true);
  const changed = {
    ...results,
    web: 'true',
    'web-gate': 'success',
    'web-build': 'success',
    'smoke-and-sanity': 'success',
  };
  assert.equal(evaluateCiStatus(changed).passed, true);
  const failure = evaluateCiStatus({ ...changed, 'web-gate': 'failure', 'web-build': 'skipped' });
  assert.equal(failure.passed, false);
  assert.match(failure.reason, /web-gate concluded failure/);
});
