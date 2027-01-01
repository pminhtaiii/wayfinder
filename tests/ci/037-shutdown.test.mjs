import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { supervise } from '../../scripts/ci/fulfillment-process.mjs';

async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw Error('Process did not reach expected state');
    await delay(50);
  }
}

test(
  'Linux shutdown reclaims a detached, uncooperative browser without killing a peer',
  {
    skip: process.platform !== 'linux',
  },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'owned-process-'));
    const pidFile = join(directory, 'browser.pid');
    const peer = spawn(
      process.execPath,
      ['-e', 'setInterval(()=>{},1000)', '--', '--user-data-dir=' + directory + '-peer/profile'],
      { detached: true, stdio: 'ignore' },
    );
    const launch = `
    const { spawn } = require('node:child_process');
    const { join } = require('node:path');
    const profile = join(process.env.TMPDIR, 'playwright_chromiumdev_profile-abc');
    require('node:fs').mkdirSync(profile);
    const browser = spawn(process.execPath, ['-e',
      "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.env.PID_FILE,String(process.pid));setInterval(()=>{},1000)",
      '--', '--user-data-dir=' + profile], {detached:true,stdio:'ignore'});
    process.on('SIGINT',()=>process.exit(1));
    setInterval(()=>{},1000);
  `;
    const child = spawn(process.execPath, ['-e', launch], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, TMPDIR: directory, PID_FILE: pidFile },
    });
    const controller = new AbortController();
    const result = supervise(child, controller.signal, directory);
    let browser;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'));
      browser = Number(readFileSync(pidFile, 'utf8'));
      controller.abort();
      await result;
      assert.equal(peer.exitCode, null);
      assert.ok(process.kill(peer.pid, 0));
      const stat = '/proc/' + browser + '/stat';
      assert.ok(!existsSync(stat) || readFileSync(stat, 'utf8').includes(') Z '));
    } finally {
      controller.abort();
      peer.kill();
      child.kill();
      if (browser && existsSync('/proc/' + browser + '/stat')) {
        try {
          process.kill(browser, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
