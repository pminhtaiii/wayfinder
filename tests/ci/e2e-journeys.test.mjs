import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import JourneyReporter from '../../scripts/ci/journey-reporter.cjs';
import { relevant } from '../../scripts/ci/e2e-policy.mjs';
import { verifyJourneys, expectedJourneys } from '../../scripts/ci/e2e-journeys.mjs';

const pass = (name) => ({ name, attempts: [{ status: 'passed', retry: 0 }] });
const expected = expectedJourneys('booking');
const clean = expected.map(pass);

test('relevant CI jobs require each journey after its own runner succeeds', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/end-to-end.yml', import.meta.url),
    'utf8',
  );
  for (const [job, lanes] of Object.entries({
    'e2e-core': ['checkout'],
    'e2e-chat-system': ['chat', 'intake', 'booking', 'replay'],
  })) {
    const section = workflow.split('  ' + job + ':')[1].split(/\n  [\w-]+:/)[0];
    assert.ok(section.includes("if: needs.e2e-policy.outputs.relevant == 'true'"));
    for (const lane of lanes) {
      assert.ok(section.includes('node scripts/ci/e2e-journeys.mjs ' + lane), lane);
    }
    if (job === 'e2e-core') {
      assert.ok(section.includes('PW_TEST_REPORTER:'));
      assert.ok(section.includes('JOURNEY_EVIDENCE:'));
      assert.ok(section.includes('test:checkout --retries=0'));
      assert.ok(section.includes('test:route-contracts'));
      assert.ok(
        section.indexOf('test:checkout --retries=0') < section.indexOf('e2e-journeys.mjs checkout'),
      );
    }
  }
});

test('approved relevance policy and independent journey inventories', () => {
  assert.equal(relevant(['docs/notes.md']), false);
  assert.equal(relevant(['apps/web/components/checkout/PassengerFormClient.tsx']), true);
  for (const [lane, count] of Object.entries({
    booking: 11,
    replay: 1,
    intake: 18,
    chat: 1,
    checkout: 2,
  })) {
    const names = expectedJourneys(lane);
    assert.equal(new Set(names).size, count);
    verifyJourneys(lane, 0, names.map(pass));
  }
});

test('empty, omitted, duplicate and substituted cases fail', () => {
  for (const cases of [
    [],
    clean.slice(1),
    [...clean, clean[0]],
    [pass('other'), ...clean.slice(1)],
  ]) {
    assert.throws(() => verifyJourneys('booking', 0, cases), /selection/);
  }
});

test('skips, failures and retries cannot satisfy a required case', () => {
  for (const attempts of [
    [],
    [{ status: 'skipped', retry: 0 }],
    [{ status: 'failed', retry: 0 }],
    [{ status: 'passed', retry: 1 }],
    [
      { status: 'failed', retry: 0 },
      { status: 'passed', retry: 1 },
    ],
  ]) {
    assert.throws(
      () => verifyJourneys('booking', 0, [{ ...clean[0], attempts }, ...clean.slice(1)]),
      /attempt/,
    );
  }
});

test('service startup failure and failed teardown invalidate browser evidence', () => {
  assert.throws(() => verifyJourneys('booking', 1, []), /runner/);
  assert.throws(() => verifyJourneys('booking', 1, clean), /runner/);
  assert.throws(() => verifyJourneys('booking', null, clean), /runner/);
});

test('reporter records relative case names and attempt outcomes without browser payloads', (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'journey-reporter-'));
  const previous = process.env.JOURNEY_EVIDENCE;
  t.after(() => {
    if (previous === undefined) delete process.env.JOURNEY_EVIDENCE;
    else process.env.JOURNEY_EVIDENCE = previous;
    rmSync(rootDir, { recursive: true, force: true });
  });
  process.env.JOURNEY_EVIDENCE = join(rootDir, 'cases.json');
  const reporter = new JourneyReporter();
  reporter.onBegin(
    { rootDir },
    {
      allTests: () =>
        expected.map((name) => {
          const [file, title] = name.split(' / ');
          return {
            location: { file: join(rootDir, file) },
            title,
            results: [{ status: 'passed', retry: 0, stdout: ['private'], attachments: ['trace'] }],
          };
        }),
    },
  );
  reporter.onEnd();
  assert.deepEqual(JSON.parse(readFileSync(process.env.JOURNEY_EVIDENCE, 'utf8')), clean);
  assert.throws(() => reporter.onEnd(), { code: 'EEXIST' });
});
