import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = new URL('../../scripts/agents/update-context.mjs', import.meta.url);
const hash = text => createHash('sha256').update(text).digest('hex');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'context-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'context'));
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'AGENTS.md'), '[Context](context/README.md)\n');
  await writeFile(join(root, 'docs/progress-checker-matrices.md'), '# Criteria\n');
  await writeFile(join(root, 'context/contract.json'), JSON.stringify({ requiredDocuments: ['context/README.md'], facts: {}, authorizationReferences: [] }));
  await writeFile(join(root, 'context/README.md'), '[Architecture](architecture.md)\n[Progress](progress_checker.md)\n');
  const source = '# Architecture\r\n\r\n## Runtime\r\n\r\nPlanned runtime.\r\n';
  await writeFile(join(root, 'context/architecture.md'), source);
  const definitions = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED', 'IMPLEMENTED_UNVERIFIED', 'VERIFIED'].map(status => `| \`${status}\` | Meaning |`).join('\n');
  await writeFile(
    join(root, 'context/progress_checker.md'),
    `# Implementation Status\n\n## Status meanings\n\n| Status | Meaning |\n|---|---|\n${definitions}\n\n## Repository observations\n\n| Area | Status | Implementation / inspected paths | Verification evidence | Inspected revision |\n|---|---|---|---|---|\n| Helpers | \`IMPLEMENTED_UNVERIFIED\` | scripts/agents/ | Old evidence | abc1234 |\n`,
  );
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '--quiet');
  git('add', '--', 'AGENTS.md', 'context', 'docs');
  const updates = [{ file: 'context/architecture.md', sha256: hash(source), edits: [{ oldText: 'Planned runtime.', newText: 'Implemented boundary; verification remains incomplete.' }] }];
  const plan = join(root, 'updates.json');
  const run = (apply = false, env = process.env) =>
    spawnSync(process.execPath, [fileURLToPath(cli), '--root', root, '--updates', plan, ...(apply ? ['--apply'] : [])], { encoding: 'utf8', windowsHide: true, env });
  return { root, source, updates, git, run, save: () => writeFile(plan, JSON.stringify({ updates })) };
}

test('preview is read-only; apply updates architecture and progress while preserving their format', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'context/progress_checker.md');
  const progress = await readFile(path, 'utf8');
  f.updates.push({ file: 'context/progress_checker.md', sha256: hash(progress), edits: [{ oldText: 'Old evidence', newText: 'CLI test passed; tests/agents/update-context.test.mjs' }] });
  await f.save();
  const preview = f.run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  const applied = f.run(true);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source.replace('Planned runtime.', 'Implemented boundary; verification remains incomplete.'));
  assert.equal(await readFile(path, 'utf8'), progress.replace('Old evidence', 'CLI test passed; tests/agents/update-context.test.mjs'));
  assert.notEqual(f.run(true).status, 0, 'reusing stale edits must fail');
});

test('apply checks proposed UTF-8 bytes before writing any page in the batch', async t => {
  const f = await fixture(t);
  const file = 'context/README.md';
  const path = join(f.root, file);
  const source = (await readFile(path, 'utf8')).padEnd(19_990, 'x');
  await writeFile(path, source);
  f.git('add', '--', file);
  const index = f.git('write-tree');
  const edit = { oldText: 'Progress', newText: 'Progress' + 'é'.repeat(10) };
  f.updates.push({ file, sha256: hash(source), edits: [edit] });
  await f.save();

  const blocked = f.run(true);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /context\/README\.md.*20010.*20000/);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  assert.equal(await readFile(path, 'utf8'), source);
  assert.deepEqual(f.git('write-tree'), index);

  edit.newText = 'Progress' + 'é'.repeat(5);
  await f.save();
  const exact = f.run(true);
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal((await readFile(path)).length, 20_000);
  assert.deepEqual(f.git('write-tree'), index);
});

test('apply rolls back when an oversized indexed page has a smaller working copy', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'context/optional.txt');
  await writeFile(path, 'x'.repeat(20_001));
  f.git('add', '--', 'context/optional.txt');
  await writeFile(path, 'short unstaged edit');
  await f.save();

  const result = f.run(true);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /context\/optional\.txt.*20001.*20000/);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  assert.equal(await readFile(path, 'utf8'), 'short unstaged edit');
  assert.equal(f.git('show', ':context/optional.txt').length, 20_001);
});

test('invalid links roll back every file written by the run', async t => {
  const f = await fixture(t);
  const progressPath = join(f.root, 'context/progress_checker.md');
  const progress = await readFile(progressPath, 'utf8');
  f.updates.push({ file: 'context/progress_checker.md', sha256: hash(progress), edits: [{ oldText: 'Old evidence', newText: '[Missing](missing.md)' }] });
  await f.save();
  const result = f.run(true);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /missing\.md/);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  assert.equal(await readFile(progressPath, 'utf8'), progress);
});

test('Booking milestone rows preserve their three columns and allow escaped pipes', async t => {
  const f = await fixture(t);
  const file = 'context/progress-checker.md';
  const source = '| Scope | Recorded state | Evidence |\n| --- | --- | --- |\n| 030 | Pending | Local tests |\n';
  await writeFile(join(f.root, file), source);
  const edit = { oldText: 'Local tests', newText: 'API | Web' };
  f.updates.push({ file, sha256: hash(source), edits: [edit] });
  await f.save();
  assert.match(f.run().stderr, /progress-checker.md:3: Expected 3 nonempty cells/);
  edit.newText = 'API \\| Web';
  await f.save();
  assert.equal(f.run().status, 0);
});

test('invalid progress format rolls back the entire context update batch', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'context/progress_checker.md');
  const progress = await readFile(path, 'utf8');
  f.updates.push({ file: 'context/progress_checker.md', sha256: hash(progress), edits: [{ oldText: 'Old evidence', newText: 'Broken | extra cell' }] });
  await f.save();
  const result = f.run(true);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /progress_checker.md:\d+: Expected 5 nonempty cells/);
  assert.equal(await readFile(path, 'utf8'), progress);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
});

test('stale, ambiguous, structural, and out-of-scope updates fail without changing context', async t => {
  for (const change of [
    u => {
      u.sha256 = '0'.repeat(64);
    },
    u => {
      u.edits[0].oldText = '\n';
    },
    u => {
      u.edits[0] = { oldText: '## Runtime', newText: '## Replaced heading' };
    },
    u => {
      u.file = '../AGENTS.md';
    },
    u => {
      u.file = 'context/active_task.md';
    },
  ]) {
    const f = await fixture(t);
    change(f.updates[0]);
    await f.save();
    const result = f.run(true);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  }
});

test('an empty update plan validates context and an existing updater lock is retained', async t => {
  const f = await fixture(t);
  f.updates.length = 0;
  await f.save();
  assert.equal(f.run(true).status, 0);
  const lock = join(f.root, 'context/.context-update.lock');
  await writeFile(lock, 'another writer');
  const busy = f.run(true);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /busy/);
  assert.equal(await readFile(lock, 'utf8'), 'another writer');
});

test('context check timeout is overridable and restores timed-out edits', async t => {
  const f = await fixture(t);
  await f.save();
  const result = f.run(true, { ...process.env, UPDATE_CONTEXT_CHECK_TIMEOUT_MS: '1' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /ETIMEDOUT/);
  assert.equal(await readFile(join(f.root, 'context/architecture.md'), 'utf8'), f.source);
  const retry = f.run(true, { ...process.env, UPDATE_CONTEXT_CHECK_TIMEOUT_MS: '120000' });
  assert.equal(retry.status, 0, retry.stderr);
});
