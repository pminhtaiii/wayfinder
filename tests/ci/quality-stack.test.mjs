import assert from 'node:assert/strict';
import test from 'node:test';
import { withStorage } from '../../scripts/ci/quality-storage.mjs';

function fixture() {
  const stopped = [];
  const docker = (command, ...args) => {
    if (command === 'run')
      return args.at(-1).startsWith('postgres') ? 'a'.repeat(64) : 'b'.repeat(64);
    if (command === 'port') return args[1] === '5432' ? '127.0.0.1:55430' : '127.0.0.1:56370';
    if (command === 'stop') stopped.push(args.at(-1));
    return 'PONG';
  };
  return { docker, stopped };
}

test('storage belongs to this run and is retired even on browser failure', async () => {
  const { docker, stopped } = fixture();
  await assert.rejects(
    withStorage(async (env) => {
      assert.equal(new URL(env.DATABASE_URL).host, '127.0.0.1:55430');
      assert.equal(env.REDIS_URL, 'redis://127.0.0.1:56370/1');
      throw Error('browser failed');
    }, docker),
    /browser failed/,
  );
  assert.deepEqual(stopped.sort(), ['a'.repeat(64), 'b'.repeat(64)]);
});

test('refuse a nonlocal mapping and reclaim only containers created so far', async () => {
  const { docker, stopped } = fixture();
  await assert.rejects(
    withStorage(assert.fail, (command, ...args) =>
      command === 'port' ? '0.0.0.0:5432' : docker(command, ...args),
    ),
    /mapping/,
  );
  assert.deepEqual(stopped, ['a'.repeat(64)]);
});

test('cleanup failure cannot pass and does not prevent remaining cleanup', async () => {
  const { docker, stopped } = fixture();
  await assert.rejects(
    withStorage(
      async () => {},
      (command, ...args) => {
        const value = docker(command, ...args);
        if (command === 'stop' && stopped.length === 1) throw Error('stop failed');
        return value;
      },
    ),
    /cleanup/,
  );
  assert.equal(stopped.length, 2);
});
