import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(readFileSync(new URL('./e2e-journeys.json', import.meta.url), 'utf8'));

export function expectedJourneys(lane) {
  if (!Object.hasOwn(manifest, lane)) throw Error('Unknown journey lane');
  return Object.entries(manifest[lane]).flatMap(([file, titles]) =>
    titles.map((title) => file + ' / ' + title),
  );
}

export function verifyJourneys(lane, exit, cases) {
  if (exit !== 0) throw Error('Journey runner failed during setup, tests or cleanup');
  const required = new Set(expectedJourneys(lane));
  if (
    !required.size ||
    cases.length !== required.size ||
    cases.some((entry) => !required.delete(entry.name))
  ) {
    throw Error('Unexpected journey selection for ' + lane);
  }
  for (const { name, attempts } of cases) {
    if (attempts.length !== 1 || attempts[0].retry !== 0 || attempts[0].status !== 'passed') {
      throw Error('Expected one passing attempt for ' + name);
    }
  }
}

function runIsolated(lane) {
  const directory = mkdtempSync(join(tmpdir(), 'journeys-'));
  try {
    const evidence = join(directory, 'cases.json');
    const result = spawnSync(
      process.execPath,
      [
        'scripts/ci/run-quality.mjs',
        ...Object.keys(manifest[lane]).map((path) => path.split('/').pop()),
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          PW_TEST_REPORTER: fileURLToPath(new URL('./journey-reporter.cjs', import.meta.url)),
          JOURNEY_EVIDENCE: evidence,
        },
      },
    );
    if (result.error) throw result.error;
    verifyJourneys(
      lane,
      result.status,
      result.status === 0 ? JSON.parse(readFileSync(evidence, 'utf8')) : [],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const lane = process.argv[2];
  expectedJourneys(lane);
  if (lane === 'checkout') {
    // The workflow invokes this only after the existing runner and teardown succeed.
    verifyJourneys(lane, 0, JSON.parse(readFileSync(process.env.JOURNEY_EVIDENCE, 'utf8')));
  } else {
    runIsolated(lane);
  }
}
