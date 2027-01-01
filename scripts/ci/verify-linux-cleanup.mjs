// Process lifecycle probe only. No booking fixtures or acceptance evidence is published.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { supervise } from './fulfillment-process.mjs';
import { runControlledLane } from './run-fulfillment-acceptance.mjs';

assert.equal(process.platform, 'linux', 'Run on Linux with Docker and Playwright Chromium');
const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { chromium } = requireWeb('@playwright/test');
const prefix = 'com.booking.fulfillment-harness.';
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 120000, stdio: 'pipe' }).trim();

function redis(worker) {
  const id = docker(
    'run',
    '--rm',
    '-d',
    '--network',
    'none',
    '--label',
    prefix + 'owner=fulfillment-harness-driver',
    '--label',
    prefix + 'worker=' + worker,
    'redis:7-alpine',
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  return id;
}

function present(id) {
  return docker('ps', '-aq', '--no-trunc', '--filter', 'id=' + id) === id;
}

function ownedBrowser(profile) {
  return readdirSync('/proc').find((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
      return (
        args.includes('--user-data-dir=' + profile) &&
        !args.some((arg) => arg.startsWith('--type='))
      );
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
      return false;
    }
  });
}

async function browserChild() {
  const profile = join(process.env.TMPDIR, 'probe-profile');
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  const page = await context.newPage();
  await page.setContent('<title>cleanup</title>');
  assert.equal(await page.title(), 'cleanup');
  const pid = ownedBrowser(profile);
  assert.ok(pid && existsSync(profile));
  process.send({ pid, profile });
  const [mode] = await once(process, 'message');
  await context.close();
  process.exitCode = mode === 'success' ? 0 : 1;
  process.disconnect();
}

async function probe(mode) {
  const abort = new AbortController();
  const interruption = new DOMException('Interrupt live worker', 'AbortError');
  let directory, browser, cache, database;
  const run = randomUUID();
  const variant = 'cleanup-probe';
  const lane = runControlledLane({ lane: 'browser', variants: [variant] }, run, {
    signal: abort.signal,
    // Test the real lane lifecycle independently of app compilation and scenario discovery.
    exists: () => true,
    readConfig: () => ({ testTimeout: 180000 }),
    docker(...args) {
      const result = docker(...args);
      if (args[0] === 'run') database = result;
      return result;
    },
    async launch(_lane, _args, { env, signal }) {
      directory = env.TMPDIR;
      cache = redis(env.FULFILLMENT_WORKER_ID);
      const child = fork(fileURLToPath(import.meta.url), ['browser'], { env, detached: true });
      const closed = supervise(child, signal, directory);
      const deadline = AbortSignal.timeout(180000);
      try {
        browser = await Promise.race([
          once(child, 'message', { signal: deadline }).then(([message]) => message),
          closed.then(() => {
            throw Error('Browser exited before readiness');
          }),
        ]);
        assert.equal(docker('exec', cache, 'redis-cli', 'ping'), 'PONG');
        if (mode === 'interrupt') {
          // Leave Redis to the runner's cancellation path.
          assert.ok(
            browser.pid && existsSync(browser.profile) && existsSync('/proc/' + browser.pid),
          );
          abort.abort(interruption);
        } else {
          child.send(mode);
          docker('rm', '-f', cache);
        }
        const status = await closed;
        if (status === 0 && mode === 'success') {
          writeFileSync(
            env.FULFILLMENT_EVIDENCE,
            JSON.stringify({
              run,
              cleanup: 'complete',
              cases: [{ variant, status: 'passed', retry: 0 }],
            }),
          );
        }
        return status;
      } catch (error) {
        abort.abort();
        await closed;
        throw error;
      }
    },
  });
  try {
    if (mode === 'interrupt') await assert.rejects(lane, (error) => error === interruption);
    else if (mode === 'failure') await assert.rejects(lane, /Controlled lane failed: browser/);
    else await lane;
    assert.ok(browser && directory && database && cache);
    for (let i = 0; i < 50 && existsSync('/proc/' + browser.pid); i++) await delay(100);
    assert.ok(!existsSync('/proc/' + browser.pid), 'Chromium process survived');
    assert.ok(!existsSync(browser.profile) && !existsSync(directory), 'Worker files survived');
    assert.ok(!present(cache) && !present(database), 'Worker container survived');
  } finally {
    for (const id of [cache, database]) if (id && present(id)) docker('rm', '-f', id);
  }
}

async function main() {
  const peer = redis(randomUUID());
  try {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      for (const mode of ['success', 'failure', 'interrupt']) {
        await probe(mode);
        assert.equal(docker('exec', peer, 'redis-cli', 'ping'), 'PONG');
        assert.equal(await page.evaluate(() => document.readyState), 'complete');
        console.log(mode + ': owned resources gone, peer healthy');
      }
    } finally {
      await browser.close();
    }
  } finally {
    docker('rm', '-f', peer);
  }
}

if (process.argv[2] === 'browser') await browserChild();
else await main();
