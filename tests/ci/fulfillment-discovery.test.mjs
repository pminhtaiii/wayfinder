import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('controlled Playwright discovery matches every required financial variant exactly once', () => {
  const result = spawnSync(
    process.execPath,
    [
      resolve(root, 'apps/web/node_modules/@playwright/test/cli.js'),
      'test',
      '--config=scripts/ci/playwright.fulfillment-acceptance.config.cjs',
      '--list',
      '--reporter=list',
    ],
    {
      cwd: root,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        FULFILLMENT_ACCEPTANCE_RUN: 'discovery',
        FULFILLMENT_OUTPUT: resolve(tmpdir(), 'fulfillment-discovery'),
      },
    },
  );
  assert.equal(result.status, 0, 'Playwright discovery failed');
  const found = Array.from(result.stdout.matchAll(/\[(A\d+\.[a-z0-9-]+)\]/g), (match) => match[1]);
  assert.deepEqual(found.sort(), [...requiredVariants].sort());
});
