import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { requiredVariants, verifyEvidence } from './fulfillment-evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const api = join(root, 'apps/api');
const web = join(root, 'apps/web');
const reporter = join(root, 'scripts/ci/fulfillment-reporter.cjs');
const browserConfig = join(root, 'scripts/ci/playwright.fulfillment-acceptance.config.cjs');
const timeoutConfig = join(api, 'test/jest-fulfillment-timeout.json');
const suites = {
  lifecycle: 'fulfillment-payment-lifecycle.e2e-spec.ts',
  reconciliation: 'fulfillment-reconciliation.e2e-spec.ts',
  timeout: 'fulfillment-provider-timeout.e2e-spec.ts',
  browser: 'fulfillment-recovery.spec.ts',
};
const inventory = {
  lifecycle: requiredVariants.filter((name) => /^A(0[1-9]|21)\./.test(name)),
  reconciliation: requiredVariants.filter((name) => /^A1[0-5]\./.test(name)),
  timeout: ['A20'],
  browser: requiredVariants,
};

function preflight(exists, readConfig) {
  const files = [
    ...Object.entries(suites).map(([lane, name]) =>
      lane === 'browser' ? 'apps/web/tests/' + name : 'apps/api/test/' + name,
    ),
    'apps/api/test/jest-fulfillment-timeout.json',
    'apps/api/test/jest-fulfillment-controlled.json',
    'apps/api/test/fulfillment-harness/bootstrap.ts',
    'apps/api/test/fulfillment-harness/server.ts',
    'apps/api/node_modules/jest/bin/jest.js',
    'apps/web/node_modules/@playwright/test/cli.js',
    'scripts/ci/fulfillment-reporter.cjs',
    'scripts/ci/playwright.fulfillment-acceptance.config.cjs',
    'tests/ci/node-network-guard.cjs',
  ];
  const missing = files.filter((file) => !exists(join(root, file)));
  if (missing.length) throw Error('Missing controlled prerequisites: ' + missing.join(', '));
  const { testTimeout } = readConfig(timeoutConfig);
  if (!Number.isSafeInteger(testTimeout) || testTimeout < 180000)
    throw Error('A20 requires a 180000 ms or longer test budget');
}

function localDocker(...args) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: ['ps', 'inspect', 'rm'].includes(args[0]) ? 15000 : 120000,
    windowsHide: true,
  });
  if (result.status !== 0 || result.error) throw Error('Controlled PostgreSQL operation failed');
  return result.stdout.trim();
}

async function withPostgres(docker, work, signal) {
  const password = randomBytes(24).toString('hex');
  const id = docker(
    'run',
    '--rm',
    '-d',
    '-p',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_DB=fulfillment_recovery_test',
    '-e',
    'POSTGRES_PASSWORD=' + password,
    'postgres:16-alpine',
  );
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Missing owned PostgreSQL identity');
  try {
    const address = docker('port', id, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw Error('Controlled database must use loopback');
    const deadline = Date.now() + 90000;
    while (true) {
      signal?.throwIfAborted();
      try {
        const ready = docker(
          'exec',
          '-e',
          'PGPASSWORD=' + password,
          id,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'fulfillment_recovery_test',
          '-Atc',
          'SELECT 1',
        );
        if (ready === '1') break;
      } catch {
        // A fresh server may still be initializing its catalog.
      }
      if (Date.now() >= deadline) throw Error('Controlled PostgreSQL did not become healthy');
      await delay(500);
    }
    return await work(
      'postgresql://postgres:' + password + '@' + address + '/fulfillment_recovery_test',
    );
  } finally {
    if (docker('stop', id) !== id) throw Error('Controlled PostgreSQL cleanup failed');
  }
}

function environment(run, directory, lane, url) {
  const env = {};
  for (const name of [
    'PATH',
    'HOME',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOCALAPPDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env,
    CI: 'true',
    NODE_ENV: 'test',
    NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS:
      '--require="' + join(root, 'tests/ci/node-network-guard.cjs').replaceAll('\\', '/') + '"',
    DATABASE_URL: url,
    FULFILLMENT_HARNESS_ADMIN_DATABASE_URL: url,
    FULFILLMENT_DATABASE_URL: url,
    FULFILLMENT_ACCEPTANCE_RUN: run,
    FULFILLMENT_VARIANTS: JSON.stringify(inventory[lane]),
    FULFILLMENT_OUTPUT: join(directory, 'browser-output'),
    FULFILLMENT_EVIDENCE: join(directory, lane + '.json'),
  };
}

function command(lane) {
  if (lane === 'browser') {
    return [
      'node_modules/@playwright/test/cli.js',
      'test',
      '--config=' + browserConfig,
      '--retries=0',
      '--workers=1',
    ];
  }
  return [
    'node_modules/jest/bin/jest.js',
    '--config=' + (lane === 'timeout' ? timeoutConfig : 'test/jest-fulfillment-controlled.json'),
    '--runInBand',
    '--reporters=' + reporter,
    '--runTestsByPath',
    'test/' + suites[lane],
  ];
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status !== 0) throw Error('Failed to stop owned worker tree');
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

function localLaunch(lane, args, { signal, ...options }) {
  // Progress is informational. Only the exclusive evidence file can pass a lane.
  console.log('Starting controlled ' + lane);
  return new Promise((finish, reject) => {
    const child = spawn(process.execPath, args, {
      ...options,
      detached: Boolean(signal) && process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.once('error', reject);
    const cancel = () => {
      try {
        stopTree(child);
      } catch (error) {
        child.kill('SIGKILL');
        reject(error);
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('close', (status) => {
      signal?.removeEventListener('abort', cancel);
      finish(status);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const match = /^FULFILLMENT (\S+) (passed|failed)$/.exec(line);
      if (match && inventory[lane].includes(match[1])) console.log(match[0]);
      const location =
        /^LOCATION (\S+) ((?:authorization|capture|supplier)-cases|fulfillment-(?:payment-lifecycle|reconciliation|provider-timeout)\.e2e-spec|bootstrap|journal)\.ts:\d{1,4}$/.exec(
          line,
        );
      if (location && inventory[lane].includes(location[1])) console.log(location[0]);
    });
  });
}

function readEvidence(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('Missing or invalid controlled evidence');
  }
}

function cleanupWorkerRedis(docker, worker, signal) {
  const label = 'com.booking.fulfillment-harness.worker';
  const list = () =>
    docker('ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=' + label + '=' + worker);
  const output = list();
  if (!output) return;
  const ids = output.split(/\r?\n/);
  for (const id of ids) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid Redis container identity');
    const labels = JSON.parse(docker('inspect', '--format', '{{json .Config.Labels}}', id));
    if (
      labels?.[label] !== worker ||
      labels['com.booking.fulfillment-harness.owner'] !== 'fulfillment-harness-driver'
    ) {
      throw Error('Redis worker ownership mismatch');
    }
  }
  docker('rm', '--force', ...ids);
  if (list()) throw Error('Redis worker cleanup failed');
  if (!signal?.aborted) throw Error('Controlled lane leaked Redis containers');
}

async function controlled(
  {
    exists = existsSync,
    readConfig = (file) => JSON.parse(readFileSync(file, 'utf8')),
    docker = localDocker,
    launch = localLaunch,
    signal,
  } = {},
  work,
) {
  signal?.throwIfAborted();
  preflight(exists, readConfig);
  const directory = mkdtempSync(join(tmpdir(), 'fulfillment-'));
  try {
    return await withPostgres(
      docker,
      async (url) => {
        return work(async (lane, run, variants) => {
          const env = environment(run, directory, lane, url);
          const args = command(lane);
          if (variants) {
            env.FULFILLMENT_VARIANTS = JSON.stringify(variants);
            if (lane === 'browser') {
              const matches = variants.map((id) => id.replaceAll('.', '\\.'));
              args.push('--grep', '\\[(?:' + matches.join('|') + ')\\]');
            }
          }
          signal?.throwIfAborted();
          // Retries may share a manifest identity, but must never share cleanup authority.
          const worker = variants ? randomBytes(16).toString('hex') : undefined;
          if (worker) env.FULFILLMENT_WORKER_ID = worker;
          let exit;
          try {
            exit = await launch(lane, args, {
              cwd: lane === 'browser' ? web : api,
              env,
              signal,
            });
          } finally {
            if (worker) cleanupWorkerRedis(docker, worker, signal);
          }
          signal?.throwIfAborted();
          if (exit !== 0) throw Error('Controlled lane failed: ' + lane);
          const evidence = readEvidence(env.FULFILLMENT_EVIDENCE);
          if (!variants && lane === 'browser') return verifyEvidence(run, evidence, exit);
          const cases = (variants ?? inventory[lane]).map((variant) => ({
            variant,
            status: 'passed',
            retry: 0,
          }));
          if (!cases.length || !isDeepStrictEqual(evidence, { run, cleanup: 'complete', cases }))
            throw Error('Invalid controlled integration evidence: ' + lane);
          return evidence;
        });
      },
      signal,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function runControlledLane({ lane, variants }, run, runtime) {
  return controlled(runtime, (execute) => execute(lane, run, variants));
}

export function runAcceptance(runtime) {
  const run = randomUUID();
  return controlled(runtime, async (execute) => {
    for (const lane of ['lifecycle', 'reconciliation', 'timeout']) await execute(lane, run);
    return execute('browser', run);
  });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw Error('Controlled acceptance does not accept overrides');
  const count = await runAcceptance();
  console.log(
    'Controlled integration and timeout checks passed with ' +
      count +
      ' browser variants and successful teardown.',
  );
}
