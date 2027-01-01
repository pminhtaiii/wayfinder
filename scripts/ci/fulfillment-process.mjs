import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Chromium is launched in its own process group. Its generated user-data
// directory belongs to this invocation's private TMPDIR, even after reparenting.
function groups(directory, known) {
  const owned = new Set();
  if (process.platform !== 'linux') return owned;
  const prefix = '--user-data-dir=' + join(directory, '/');
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync('/proc/' + entry + '/stat', 'utf8');
      const [state, , group] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
      if (state === 'Z' || Number(group) <= 1) continue;
      if (known.has(Number(group))) {
        owned.add(Number(group));
        continue;
      }
      if (entry !== group) continue;
      const args = readFileSync('/proc/' + entry + '/cmdline', 'utf8').split('\0');
      if (args.some((arg) => arg.startsWith(prefix))) owned.add(Number(group));
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return owned;
}

function send(group, signal) {
  try {
    process.kill(-group, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function shutdown(child, directory) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status !== 0) throw Error('Failed to stop owned worker tree');
    return;
  }

  // Let Playwright run its handlers first. If it exits without its browser,
  // retain the browser group identity until even its subprocesses have exited.
  child.kill('SIGINT');
  let known = new Set([child.pid]);
  const live = () => {
    if (process.platform === 'linux') {
      known = groups(directory, known);
      return known.size;
    }
    for (const group of known) {
      try {
        process.kill(-group, 0);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        known.delete(group);
      }
    }
    return known.size;
  };
  for (const [signal, ms] of [
    [null, 2000],
    ['SIGTERM', 1000],
    ['SIGKILL', 2000],
  ]) {
    if (!live()) return;
    if (signal) for (const group of known) send(group, signal);
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await delay(100);
      if (!live()) return;
    }
  }
  throw Error('Worker processes survived shutdown');
}

// Resolve only after both the direct child and detached groups have exited.
export async function supervise(child, signal, directory) {
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (!signal) return closed;
  let stopping;
  let wake;
  const aborted = new Promise((resolve) => {
    wake = resolve;
  });
  const cancel = () => {
    stopping = shutdown(child, directory);
    wake(stopping);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    const status = await Promise.race([closed, aborted]);
    if (stopping) {
      await stopping;
      return closed;
    }
    return status;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
