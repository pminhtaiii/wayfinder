import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareInventory,
  inventory,
  playwrightSelection,
  workflowSelections,
} from '../../scripts/ci/test-inventory.mjs';

const source = { file: 'apps/web/tests/checkout.pipeline.ts', ids: ['checkout'] };
const selection = {
  command: 'pnpm --filter @web/frontend test:checkout',
  events: ['pull_request'],
  files: [source],
};

test('reports discovered tests independently of the commands that selected them', () => {
  const missing = { file: 'tests/ci/new.test.mjs', ids: ['new check'] };
  const result = compareInventory([source, missing], [selection]);
  assert.deepEqual(result.issues, [{ kind: 'orphan', file: missing.file }]);
  assert.deepEqual(result.tests[0].selections, [
    { command: selection.command, events: selection.events, ids: source.ids },
  ]);
});
test('compares empty selectors, case omissions, skips and intentional overlap', () => {
  const duplicate = { ...selection, command: 'another CI suite' };
  const skipped = { ...source, skipped: [1] };
  const empty = { ...selection, command: 'never runs', files: [] };
  const report = compareInventory([skipped], [selection, duplicate, empty]);
  assert.deepEqual(report.issues.map(({ kind }) => kind).sort(), ['empty', 'overlap', 'skip']);
  const exception = {
    file: source.file,
    kind: 'overlap',
    commands: [selection.command, duplicate.command],
    owner: 'web',
    reason: 'separate gates',
    expiry: '2027-05-01',
  };
  const run = (rule) => compareInventory([source], [selection, duplicate], [rule], '2027-01-01');
  assert.deepEqual(run(exception).issues, []);
  for (const change of [
    { owner: '' },
    { reason: '' },
    { expiry: '2026-12-01' },
    { commands: ['other'] },
  ]) {
    assert.ok(run({ ...exception, ...change }).issues.length);
  }
  const subset = { ...selection, files: [{ ...source, ids: [] }] };
  assert.ok(compareInventory([source], [subset]).issues.some(({ kind }) => kind === 'uncollected'));
});

test('custom checkout, protected selectors and new contributor tests map to actual commands', () => {
  const report = inventory();
  const commands = (path) =>
    report.tests.find(({ file }) => file === path).selections.map((item) => item.command);
  assert.ok(commands(source.file).some((cmd) => cmd.includes('test:checkout')));
  assert.ok(commands('tests/ci/037-inventory.test.mjs').includes('pnpm run test:contributors'));
  const controlled = 'node scripts/ci/run-fulfillment-acceptance.mjs';
  for (const lane of ['payment-lifecycle', 'reconciliation', 'provider-timeout']) {
    assert.ok(commands('apps/api/test/fulfillment-' + lane + '.e2e-spec.ts').includes(controlled));
  }
  assert.ok(commands('apps/web/tests/fulfillment-recovery.spec.ts').includes(controlled));
  assert.ok(
    !commands('apps/api/test/fulfillment-recovery-migration.e2e-spec.ts').includes(controlled),
  );
  assert.ok(!report.issues.some(({ kind }) => kind === 'collection-failed' || kind === 'empty'));
});

test('a partial selection must account for every case across all commands', () => {
  const file = 'a';
  const a = { file, ids: ['one', 'two'] };
  const first = { ...selection, files: [{ file, ids: ['one'] }] };
  const second = { ...selection, command: 'other', files: [{ file, ids: ['two'] }] };
  assert.deepEqual(compareInventory([a], [first]).issues, [
    { kind: 'uncollected', file, ids: ['two'] },
  ]);
  assert.deepEqual(compareInventory([a], [first, second]).issues, []);
});

test('runtime IDs retain their own identity while accounting for source cases', () => {
  const file = 'tests/test_a.py';
  const sourceCases = { file, ids: ['test_1', 'test_2'] };
  const first = {
    ...selection,
    files: [{ file, ids: ['test_1[a]', 'test_1[b]'], sourceIds: ['test_1', 'test_1'] }],
  };
  const second = {
    ...selection,
    files: [{ file, ids: ['test_2'], sourceIds: ['test_2'] }],
  };
  assert.deepEqual(compareInventory([sourceCases], [first]).issues, [
    { kind: 'uncollected', file, ids: ['test_2'] },
  ]);
  const report = compareInventory([sourceCases], [first, second]);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.tests[0].selections[0].ids, first.files[0].ids);
});

test('Playwright helper registrations belong to the top-level spec even in nested suites', () => {
  const file = 'apps/web/tests/variants/fulfillment-recovery.spec.ts';
  const rootDir = new URL('../../apps/web/tests/', import.meta.url);
  const suite = {
    file: 'variants/fulfillment-recovery.spec.ts',
    specs: [{ file: 'variants/financial-case.ts', id: 'replay', line: 17 }],
    suites: [{ specs: [{ file: 'variants/financial-case.ts', id: 'refund', line: 17 }] }],
  };
  const [entry] = playwrightSelection({
    config: { rootDir: fileURLToPath(rootDir) },
    suites: [suite],
  });
  assert.equal(entry.file, file);
  assert.deepEqual(entry.ids, ['replay', 'refund']);
});

test('CLI summaries never include dynamic case names, commands or error messages', async () => {
  const { inventorySummary } = await import('../../scripts/ci/test-inventory.mjs');
  const result = inventorySummary(() => ({
    tests: [{ ids: ['private-case'], selections: [{ command: 'private-command' }] }],
    accepted: [],
    issues: [{ kind: 'orphan', file: 'private-path' }, { kind: 'private-issue' }],
  }));
  assert.deepEqual(JSON.parse(result.output), {
    files: 1,
    issues: 2,
    accepted: 0,
    orphan: 1,
    empty: 0,
    overlap: 0,
    skip: 0,
    expired: 0,
    uncollected: 0,
    'collection-failed': 0,
  });
  const failure = inventorySummary(() => {
    throw Error('private-path');
  });
  assert.equal(failure.exitCode, 1);
  assert.deepEqual(JSON.parse(failure.output), { 'collection-failed': 1 });
});

test('scheduled runtime checks do not claim change-gated suites', () => {
  const selections = inventory().tests.flatMap((entry) => entry.selections);
  for (const command of [
    'pnpm --filter @web/frontend test:unit',
    'pnpm --filter @api/backend run test:ci',
    'uv run --package agent pytest apps/agent/tests -m "not redis_integration"',
    'node scripts/ci/run-smoke-sanity.mjs --mode=ci',
    'pnpm --filter @web/frontend test:characterization',
  ]) {
    const match = selections.find((item) => item.command === command);
    assert.ok(match, command);
    assert.ok(match.events.includes('pull_request'), command);
    assert.ok(match.events.includes('push'), command);
    assert.ok(!match.events.includes('schedule'), command);
    assert.equal(
      match.events.includes('workflow_dispatch'),
      /smoke|characterization/.test(command),
    );
  }
});

test('scheduled jobs remain visible and step event guards apply only to that step', () => {
  const results = workflowSelections(
    [
      'on:',
      '  pull_request:',
      '  schedule:',
      'jobs:',
      '  security:',
      "    if: needs.detect-changes.outputs.security == 'true'",
      '    steps:',
      '      - run: always-selected',
      "      - if: github.event_name == 'schedule'",
      '        run: scheduled-only',
      '      - run: unscheduled',
      "        if: github.event_name != 'schedule'",
    ].join('\n'),
  );
  assert.deepEqual(results, [
    { commands: ['always-selected'], events: ['pull_request', 'schedule'] },
    { commands: ['scheduled-only'], events: ['schedule'] },
    { commands: ['unscheduled'], events: ['pull_request'] },
  ]);
});
