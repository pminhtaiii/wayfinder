import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));

// Isolate process mocks in the child. Exercise both real runners and the storage
// lifecycle without launching Docker, Prisma or Playwright.
function invoke(...args) {
  const probe = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    cp.execFileSync = (command, [op, ...args]) => {
      if (command !== 'docker') throw Error('Unexpected command');
      if (op === 'run') return args.at(-1).startsWith('postgres') ? 'a'.repeat(64) : 'b'.repeat(64);
      if (op === 'port') return args[1] === '5432' ? '127.0.0.1:55430' : '127.0.0.1:56370';
      if (op === 'stop') console.log('stopped');
      return 'PONG';
    };
    cp.spawnSync = (_, argv, { env }) => {
      console.log(JSON.stringify({
        argv, lane: env.QUALITY_LANE,
        database: env.DATABASE_URL && new URL(env.DATABASE_URL).host,
        redis: env.REDIS_URL,
      }));
      return { status: 0 };
    };
    syncBuiltinESMExports();
    await import('./scripts/run-playwright.mjs');
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe, 'runner', ...args], {
    cwd: web,
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://ambient.invalid/db',
      REDIS_URL: 'redis://ambient.invalid/0',
    },
  });
}

test('system uses disposable storage for every step and fixes the T093 selection', () => {
  const result = invoke('system', '-g', 'signed search', '--reporter=line', '--retries=0');
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.deepEqual(lines.splice(-2), ['stopped', 'stopped']);
  const steps = lines.map((line) => JSON.parse(line));
  assert.equal(steps.length, 4);
  for (const step of steps) {
    assert.equal(step.database, '127.0.0.1:55430');
    assert.equal(step.redis, 'redis://127.0.0.1:56370/1');
    assert.equal(step.lane, 'chat');
  }
  const args = steps.at(-1).argv;
  for (const value of [
    '--config=tests/playwright.quality.config.ts',
    '--retries=0',
    'chat-t093-real-flow.spec.ts',
    '--grep=signed search',
    '--reporter=line',
  ]) {
    assert.ok(args.includes(value), value);
  }
});

test('system rejects alternative configs, selectors and retries before launching anything', () => {
  for (const args of [
    ['--config=x'],
    ['--list', '-c', 'x'],
    ['other.spec.ts'],
    ['--retries=1'],
    ['--grep', '--list'],
  ]) {
    const result = invoke('system', ...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
});

test('discovery is database-free and cannot replace the selected file', () => {
  const result = invoke('system', '--list', '--reporter=list');
  assert.equal(result.status, 0, result.stderr);
  const { argv, database, redis } = JSON.parse(result.stdout);
  assert.ok(argv.includes('--list'));
  assert.ok(argv.includes('tests/chat-t093-real-flow.spec.ts'));
  assert.equal(database, undefined);
  assert.equal(redis, undefined);
});
