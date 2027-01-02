import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { git, readJson } from '../../scripts/agents/agent-store.mjs';

const exec = promisify(execFile);
const session = '2027-01-02/ci';
const worker = (id) => ({ id, task: 'check', summary: 'Run check', paths: [id + '.mjs'] });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worker test-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const primary = join(root, 'primary');
  const integration = join(root, 'integration');
  const area = join(primary, '.agent-work');
  const state = join(area, 'state');
  await mkdir(join(primary, 'context'), { recursive: true });
  await writeFile(join(primary, '.gitignore'), '.agent-work/\n');
  await writeFile(join(primary, 'context/README.md'), 'tracked\n');
  git(primary, ['init', '-q', '-b', 'main']);
  git(primary, ['add', '.']);
  git(primary, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'initial',
  ]);
  git(primary, ['remote', 'add', 'origin', primary]);
  git(primary, ['worktree', 'add', '-qb', 'integration', integration]);
  await mkdir(state, { recursive: true });
  await mkdir(join(area, session), { recursive: true });
  await writeFile(
    join(area, session, 'session.json'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: 'flight-booking-system-root',
      date: '2027-01-02',
      id: 'ci',
      status: 'active',
    }),
  );
  const run = async (name, ...args) => {
    const file = fileURLToPath(new URL('../../scripts/agents/' + name + '.mjs', import.meta.url));
    const { stdout } = await exec(process.execPath, [file, ...args], {
      cwd: integration,
      windowsHide: true,
    });
    return stdout;
  };
  async function start(ids) {
    const path = join(root, 'workers.json');
    await writeFile(path, JSON.stringify(ids.map(worker)));
    return JSON.parse(await run('start-workers', '--session', session, '--workers', path));
  }
  return { primary, integration, area, state, run, start };
}

test('three linked-checkout workers use one primary session and qualify for cleanup after handoff', async (t) => {
  const { primary, integration, area, state, run, start } = await fixture(t);
  for (const path of [primary, integration]) await writeFile(join(path, 'context/README.md'), path);
  const ids = ['one', 'two', 'three'];
  const reports = await start(ids);
  assert.deepEqual(
    reports.map((report) => report.id),
    ids,
  );
  const entries = await readJson(join(state, 'active-tasks.json'));
  assert.equal(entries.length, 3);
  for (const { id, ready, path } of reports) {
    assert.equal(ready, true);
    assert.equal(path, join(area, 'worktrees', id));
    const entry = entries.find((item) => item.owner === id);
    assert.equal(entry.session, session);
    const receipt = await readJson(join(area, 'worktree-receipts', id + '.json'));
    assert.equal(receipt.integrationRef, 'refs/heads/integration');
    assert.equal(receipt.session, session);
    await run(
      'active-task',
      'handoff',
      '--root',
      path,
      '--owner',
      id,
      '--task',
      'check',
      '--result',
      'Verified',
    );
    await run(
      'agent-worktree',
      'accept',
      '--root',
      primary,
      '--id',
      id,
      '--evidence',
      'context/README.md',
      '--workers-stopped',
    );
    const preview = JSON.parse(
      await run('agent-worktree', 'cleanup', '--root', primary, '--id', id),
    );
    assert.equal(preview.eligible, true, preview.reason);
    assert.equal(preview.removed, false);
  }
  for (const path of [primary, integration])
    assert.equal(await readFile(join(path, 'context/README.md'), 'utf8'), path);
});

test('a held registry lock leaves no ready worker or stolen lock', async (t) => {
  const { state, start } = await fixture(t);
  const lock = join(state, 'active-task.lock');
  await writeFile(lock, 'another writer');
  await assert.rejects(start(['held']), (error) => {
    assert.match(error.stderr, /retry after the writer finishes/);
    assert.equal(JSON.parse(error.stdout)[0].ready, false);
    return true;
  });
  assert.equal(await readFile(lock, 'utf8'), 'another writer');
  await assert.rejects(readFile(join(state, 'active-tasks.json')), { code: 'ENOENT' });
});
