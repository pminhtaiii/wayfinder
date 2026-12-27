// Execute real TypeScript through the same locked Jest runner as API unit tests.
// Only the disposable checkout receives source substitutions.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const paths = args.filter((arg) => !arg.startsWith('--'));
const flags = args.filter((arg) => arg.startsWith('--'));
if (
  paths.length > 1 ||
  flags.length > 1 ||
  flags.some((flag) => !['--original-suite', '--boundary-only'].includes(flag))
) {
  throw Error(
    'Usage: node scripts/mutation/fulfillment.mjs [directory] [--original-suite|--boundary-only]',
  );
}
const output = resolve(paths[0] ?? join(root, '.scratch', 'mutation'));
mkdirSync(output, { recursive: true });
const run = mkdtempSync(join(output, 'fulfillment-'));
console.log('Experiment:', run);
for (const path of [
  'tsconfig.json',
  'scripts/ci/run-api-task.mjs',
  'apps/api/package.json',
  'apps/api/tsconfig.json',
  'apps/api/jest-unit.json',
  'apps/api/src',
  'packages/shared/src',
  'packages/shared/dist',
]) {
  cpSync(join(root, path), join(run, path), { recursive: true });
}
// pnpm's package links can point back to the workspace-level virtual store.
for (const path of ['node_modules', 'apps/api/node_modules', 'packages/shared/node_modules']) {
  symlinkSync(join(root, path), join(run, path), 'junction');
}
const folder = 'apps/api/src/payment-fulfillment';
// Run type-checking separately. Rechecking every Nest module for every
// single-expression mutation measures compilation instead of the assertions.
const tsconfig = join(run, 'apps/api/tsconfig.json');
const settings = JSON.parse(readFileSync(tsconfig, 'utf8'));
settings.compilerOptions.isolatedModules = true;
writeFileSync(tsconfig, JSON.stringify(settings));
const config = folder + '/fulfillment-recovery.config.ts';
const saga = folder + '/payment-fulfillment.saga.ts';
const tests = [config, saga].map((path) => path.replace(/\.ts$/, '.spec.ts'));
const boundary = folder + '/fulfillment-recovery.boundary.spec.ts';
if (existsSync(join(run, boundary)) && !flags.includes('--original-suite')) tests.push(boundary);

const hashes = {};
for (const path of [
  config,
  saga,
  ...tests,
  'apps/api/jest-unit.json',
  'apps/api/tsconfig.json',
  'scripts/ci/run-api-task.mjs',
]) {
  hashes[path] = createHash('sha256')
    .update(readFileSync(join(run, path)))
    .digest('hex');
}
writeFileSync(join(run, 'hashes.json'), JSON.stringify(hashes, null, 2));
function exercise(label, selected) {
  const start = Date.now();
  const report = join(run, label + '.json');
  const result = spawnSync(
    process.execPath,
    [
      'scripts/ci/run-api-task.mjs',
      'test:unit',
      '--json',
      '--outputFile',
      report,
      '--runTestsByPath',
      ...selected.map((path) => join(run, path)),
    ],
    {
      cwd: run,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        NODE_OPTIONS:
          '--require="' + join(root, 'tests/ci/node-network-guard.cjs').replaceAll('\\', '/') + '"',
        STRIPE_SECRET_KEY: 'sk_test_local_fixture',
        STRIPE_WEBHOOK_SECRET: 'whsec_local_fixture',
      },
    },
  );
  writeFileSync(join(run, label + '.log'), result.stdout + result.stderr);
  if (result.error) throw result.error;
  if (!existsSync(report)) throw Error(result.stderr.slice(-1500));
  const data = JSON.parse(readFileSync(report, 'utf8'));
  const failed = data.testResults.flatMap((suite) =>
    suite.assertionResults.filter((test) => test.status === 'failed').map((test) => test.fullName),
  );
  console.log(
    label,
    Date.now() - start,
    'ms',
    'exit',
    result.status,
    'passed',
    data.numPassedTests,
    'failed',
    failed,
  );
  if (
    data.numRuntimeErrorTestSuites ||
    !data.numTotalTests ||
    data.numTotalTestSuites !== selected.length ||
    result.status !== (failed.length ? 1 : 0) ||
    (label === 'baseline' && failed.length)
  ) {
    throw Error('Inconclusive run. See ' + report);
  }
}

const focused = flags.includes('--boundary-only');
if (focused && !tests.includes(boundary)) throw Error('Missing authorization margin test.');
exercise('baseline', focused ? [boundary] : tests);
for (const [label, source, before, after] of [
  [
    'retry-limit',
    saga,
    '              bookingIntent.paymentAttemptCount < 2',
    '              bookingIntent.paymentAttemptCount <= 2',
  ],
  ['renewal', config, 'LEASE_RENEW_INTERVAL_MS >=', 'LEASE_RENEW_INTERVAL_MS >'],
  ['precision', config, 'Number.isSafeInteger', 'Number.isInteger'],
]) {
  if (focused && label !== 'precision') continue;
  const path = join(run, source);
  const original = readFileSync(path, 'utf8');
  if (original.split(before).length !== 2)
    throw Error('Expected one matching expression for ' + label);
  try {
    writeFileSync(path, original.replace(before, after));
    exercise(
      label,
      focused
        ? [boundary]
        : tests.filter((test) => (source === saga) === test.includes('payment-fulfillment.saga')),
    );
  } finally {
    writeFileSync(path, original);
  }
}
