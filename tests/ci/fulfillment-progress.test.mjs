import assert from 'node:assert/strict';
import test from 'node:test';
import Reporter from '../../scripts/ci/fulfillment-reporter.cjs';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';

function browserCase(variant, changes = {}) {
  const result = {
    retry: 0,
    status: 'passed',
    annotations: [{ type: 'fulfillment-cleanup', description: 'complete' }],
    ...changes,
  };
  return { title: `[${variant}] private details`, expectedStatus: 'passed', results: [result] };
}

test('database progress never includes raw failures or unknown filenames', async (t) => {
  const lines = [];
  t.mock.method(process.stdout, 'write', (line) => {
    lines.push(line);
    return true;
  });
  const reporter = new Reporter();
  for (const [variant, file] of [
    ['A01.confirmed', 'supplier-cases'],
    ['A20', 'private'],
    ['A01.unknown', 'bootstrap'],
  ]) {
    await reporter.onTestCaseResult(null, {
      title: `[${variant}] private title`,
      status: 'failed',
      failureMessages: [`private error at private-folder/${file}.ts:27:42`],
    });
  }
  assert.deepEqual(lines, [
    'FULFILLMENT A01.confirmed failed\n',
    'LOCATION A01.confirmed supplier-cases.ts:27\n',
    'FULFILLMENT A20 failed\n',
  ]);
});

function progress(t, cases) {
  const lines = [];
  t.mock.method(process.stdout, 'write', (line) => {
    lines.push(line);
    return true;
  });
  const reporter = new Reporter();
  assert.equal(reporter.printsToStdio(), true);
  reporter.onBegin({}, { allTests: () => cases });
  for (const item of cases) reporter.onTestEnd(item, item.results[0]);
  return { reporter, lines };
}

test('only approved browser identifiers reach stdout, even on an interrupted run', async (t) => {
  const cases = requiredVariants.map((variant) => browserCase(variant));
  cases.push(
    browserCase('A01.unapproved'),
    browserCase('A20'),
    browserCase('A01.confirmed\nsecret'),
  );
  const { reporter, lines } = progress(t, cases);
  await assert.rejects(reporter.onEnd({ status: 'interrupted' }), /Controlled browser run failed/);
  assert.deepEqual(
    lines,
    requiredVariants.map((id) => `FULFILLMENT ${id} passed\n`),
  );
});

test('unclean, skipped and retried cases emit only failed and still block acceptance', async (t) => {
  const cases = [
    { status: 'failed', errors: [{ message: 'private exception' }] },
    { status: 'skipped' },
    { status: 'timedOut' },
    { status: 'private status' },
    { retry: 1 },
    { attachments: [{ body: 'private body' }] },
    { stdout: ['private output'] },
    { stderr: ['private diagnostic'] },
    { annotations: [] },
  ].map((changes, i) => browserCase(requiredVariants[i], changes));
  const prior = process.env.FULFILLMENT_VARIANTS;
  t.after(() => {
    if (prior === undefined) delete process.env.FULFILLMENT_VARIANTS;
    else process.env.FULFILLMENT_VARIANTS = prior;
  });
  const ids = requiredVariants.slice(0, cases.length);
  process.env.FULFILLMENT_VARIANTS = JSON.stringify(ids);
  const { reporter, lines } = progress(t, cases);
  await assert.rejects(reporter.onEnd({ status: 'passed' }), /Missing clean browser outcome/);
  assert.deepEqual(
    lines,
    ids.map((id) => `FULFILLMENT ${id} failed\n`),
  );
});
