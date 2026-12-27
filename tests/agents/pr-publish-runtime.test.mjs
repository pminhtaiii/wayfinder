import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

for (const [entry, script] of [
  ['check-dependency-install.mjs', 'check:dependency-install'],
  ['check-runtime.mjs', 'validate:runtime'],
]) {
  test('full publication dispatches ' + script + ' and preserves failures', t => {
    assert.ok(scripts[script], 'missing root package script');
    const cwd = mkdtempSync(join(tmpdir(), 'publish-gate-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const windows = process.platform === 'win32';
    writeFileSync(
      join(cwd, windows ? 'pnpm.cmd' : 'pnpm'),
      windows ? '@echo %*\r\n@exit /b %GATE_EXIT%\r\n' : '#!/bin/sh\necho "$@"\nexit "$GATE_EXIT"\n',
      { mode: 0o755 },
    );
    for (const status of [0, 7]) {
      const result = spawnSync(process.execPath, [join(root, 'scripts/ci', entry)], {
        cwd,
        env: { ...process.env, PATH: cwd + delimiter + process.env.PATH, GATE_EXIT: String(status) },
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout.trim(), 'run ' + script);
    }
  });
}
