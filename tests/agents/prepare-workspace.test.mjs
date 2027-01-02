import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { prepareWorkspace } from '../../scripts/agents/prepare-workspace.mjs';

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'checkout-'));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const root = join(parent, 'nested workspace');
  const put = (path, value = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  for (const path of [
    '../pnpm-lock.yaml',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
    'patches/example.patch',
    'packages/shared/src/index.ts',
    'apps/api/prisma/schema.prisma',
  ])
    put(path);
  for (const path of [
    'package.json',
    'tsconfig.json',
    'apps/agent/package.json',
    'apps/api/package.json',
    'apps/web/package.json',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
  ])
    put(path, '{}');
  const commands = [];
  const checks = [];
  const run = (bin, args) => {
    const command = args.join(' ');
    if (command === '--version') return bin === 'uv' ? 'uv 0.12.0' : '10.34.5';
    if (bin === process.execPath) {
      checks.push(args[0]);
      if (checks.length > 2 && (!process.env.MEASURE_WORKSPACE || checks.length > 12)) return;
      return execFileSync(bin, args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        stdio: 'pipe',
      });
    }
    commands.push(command);
    if (command.startsWith('install')) {
      put('node_modules/.modules.yaml');
      put(
        'node_modules/@prisma/client/index.js',
        "module.exports = require('.prisma/client/default');",
      );
    }
    if (command === 'build:shared') {
      put('packages/shared/dist/index.js');
      put('packages/shared/dist/index.d.ts');
      put(
        'packages/shared/dist/types/flight-search.types.spec.js',
        "require('node:test')('focused', () => {});",
      );
    }
    if (command.endsWith('prisma generate'))
      put('node_modules/.prisma/client/default.js', 'exports.PrismaClient = class {};');
  };
  return {
    root,
    run,
    put,
    commands,
    checks,
    prepare: (options) => prepareWorkspace({ root, run, ...options }),
  };
}

test('isolated cold and five warm fixture runs execute a focused test every time', (t) => {
  const { prepare, commands, put, checks, run } = fixture(t);
  const cold = prepare();
  assert.ok(cold.parentWorkspace);
  const steps = [
    'install --frozen-lockfile',
    'build:shared',
    '--filter @api/backend exec prisma generate',
  ];
  assert.deepEqual(commands, steps);
  commands.length = 0;
  const warm = Array.from({ length: 5 }, () => prepare().elapsedMs);
  if (process.env.MEASURE_WORKSPACE) {
    t.diagnostic(JSON.stringify({ fixtureColdMs: cold.elapsedMs, fixtureWarmMs: warm }));
  }
  assert.deepEqual(checks, Array(6).fill(['-e', '--test']).flat());
  assert.deepEqual(commands, []);
  put('packages/shared/src/index.ts', 'changed');
  prepare();
  assert.deepEqual(commands.splice(0), [steps[1]]);
  put('apps/api/prisma/schema.prisma', 'changed');
  prepare();
  assert.deepEqual(commands.splice(0), [steps[2]]);
  put('pnpm-lock.yaml', 'changed');
  prepare();
  assert.deepEqual(commands.splice(0), steps);
  prepare({ nodeVersion: 'v22.1.2' });
  assert.deepEqual(commands.splice(0), steps);
  assert.throws(
    () =>
      prepare({
        nodeVersion: 'v22.1.2',
        run(bin, args) {
          if (args[0] === '--test') throw Error('failed focused test');
          return run(bin, args);
        },
      }),
    /failed focused test/,
  );
});

test('rejects wrong tool versions and escaped mutable outputs before installation', (t) => {
  const { prepare, root, commands } = fixture(t);
  assert.throws(() => prepare({ run: () => '12.5.1' }), /10.34.5/);
  symlinkSync(dirname(root), join(root, 'node_modules'), 'junction');
  assert.throws(() => prepare(), /node_modules/);
  assert.deepEqual(commands, []);
});

for (const redirectedPackage of [false, true]) {
  const label = redirectedPackage ? 'client package' : 'pnpm generated directory';
  test('refuses a linked external ' + label + ' before Prisma generation', (t) => {
    const { root, commands, prepare, put } = fixture(t);
    const modules = redirectedPackage ? '../peer' : 'node_modules/.pnpm/mock/node_modules';
    const client = modules + '/@prisma/client';
    put(client + '/index.js');
    mkdirSync(join(root, 'apps/api/node_modules/@prisma'), { recursive: true });
    symlinkSync(join(root, client), join(root, 'apps/api/node_modules/@prisma/client'), 'junction');
    if (!redirectedPackage) {
      put('../peer/client/default.js');
      symlinkSync(join(root, '../peer'), join(root, modules, '.prisma'), 'junction');
    }
    assert.throws(() => prepare(), /External Prisma package|Linked Prisma output/);
    assert.equal(
      commands.some((command) => command.endsWith('prisma generate')),
      false,
    );
  });
}

test('parent Prisma resolution cannot satisfy a missing generated client', (t) => {
  const { prepare, run, put } = fixture(t);
  put('../node_modules/.prisma/client/default.js', 'exports.PrismaClient = class {};');
  assert.throws(
    () => prepare({ run: (bin, args) => (args.includes('generate') ? undefined : run(bin, args)) }),
    /Prisma|client/,
  );
});

test('optional Python preparation syncs only the locked agent', (t) => {
  const { prepare, commands } = fixture(t);
  prepare({ python: true });
  assert.ok(commands.includes('sync --locked --package agent --python 3.11'));
});
