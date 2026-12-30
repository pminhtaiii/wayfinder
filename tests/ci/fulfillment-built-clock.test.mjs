import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

test('the built API and its isolated controller share the compiled recovery clock', async (t) => {
  // Contributor checks run before the API build. Compile only the actual clock
  // into an isolated tree with no src, ts-node or database connection.
  const root = mkdtempSync(join(tmpdir(), 'fulfillment-built-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = join(root, 'test/fulfillment-harness/controlled-clock.cjs');
  const entry = join(root, 'dist/main.js');
  mkdirSync(join(root, 'test/fulfillment-harness'), { recursive: true });
  mkdirSync(join(root, 'dist/payment-fulfillment'), { recursive: true });
  const api = new URL('../../apps/api/', import.meta.url);
  copyFileSync(new URL('test/fulfillment-harness/controlled-clock.cjs', api), preload);
  const source = readFileSync(new URL('src/payment-fulfillment/recovery-clock.ts', api), 'utf8');
  const built = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  writeFileSync(join(root, 'dist/payment-fulfillment/recovery-clock.js'), built.outputText);
  writeFileSync(
    entry,
    `const { recoveryClock } = require('./payment-fulfillment/recovery-clock');
     process.once('message', () => {
       process.send(recoveryClock.now().getTime() - Date.now());
       process.disconnect();
     });`,
  );
  const child = fork(entry, [], {
    cwd: root,
    execArgv: ['-r', preload],
    env: {
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: 'test',
      FULFILLMENT_HARNESS_RUN_ID: 'run-' + randomUUID(),
    },
  });
  const messages = [];
  child.on('message', (value) => messages.push(value));
  const exited = once(child, 'exit');
  const timeout = setTimeout(() => child.kill(), 30000);
  try {
    child.send(900000);
    assert.equal((await exited)[0], 0);
    assert.equal(messages[0], 'applied');
    assert.ok(Math.abs(messages[1] - 900000) < 1000);
  } finally {
    clearTimeout(timeout);
    if (child.connected) child.kill();
  }
});
