import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('run-local recovery controls leave wall time and unrelated processes alone', async () => {
  const child = spawn(
    process.execPath,
    [
      '-r',
      'ts-node/register/transpile-only',
      '-r',
      './test/fulfillment-harness/controlled-clock.cjs',
      '-e',
      `
      const {recoveryClock} = require('./src/payment-fulfillment/recovery-clock');
      process.on('message', () => {
        process.send({
          delta: recoveryClock.now().getTime() - Date.now(),
          lease: process.env.FULFILLMENT_RECOVERY_LEASE_MS,
          enabled: process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY,
        });
      });
    `,
    ],
    {
      cwd: fileURLToPath(new URL('../../apps/api/', import.meta.url)),
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        FULFILLMENT_HARNESS_RUN_ID: 'run-' + randomUUID(),
        FEATURE_FLAG_FULFILLMENT_RECOVERY: 'true',
      },
    },
  );
  const messages = [];
  child.on('message', (message) => messages.push(message));
  // IPC disconnect and stdio close can arrive in either order on Windows.
  // Once all replies are in, only the process exit status remains to check.
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    for (const command of [-1, 900000, 1000, 'short-lease', 'disable']) child.send(command);
    child.on('message', () => {
      if (messages.length === 10) child.disconnect();
    });
    assert.equal((await exited)[0], 0);
    assert.deepEqual(
      messages.filter((m) => typeof m === 'string'),
      ['invalid', 'applied', 'applied', 'applied', 'applied'],
    );
    const observations = messages.filter((m) => typeof m === 'object');
    for (const [index, delta] of [0, 900000, 901000, 901000, 901000].entries()) {
      assert.ok(Math.abs(observations[index].delta - delta) < 1000);
    }
    assert.equal(observations[2].lease, undefined);
    assert.equal(observations[3].lease, '10000');
    assert.equal(observations[3].enabled, 'true');
    assert.equal(observations[4].enabled, 'false');
  } finally {
    clearTimeout(timer);
    if (child.connected) child.kill();
  }
});
