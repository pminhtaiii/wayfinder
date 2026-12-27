import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fixture, git, run } from './support/agent-context-fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function success(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

for (const mode of ['maintenance', 'ticket']) {
  test(mode + ' reaches a verified local worker handoff with no Git remote', async t => {
    const current = await fixture(t);
    const checkout = current.root;
    await cp(join(root, 'context/active_task.md'), join(checkout, 'context/active_task.md'));
    const source = 'docs/spec.md';
    const ticket = 'specs/sample/tickets/01-save-check-command.md';
    const declared = [source];
    if (mode === 'ticket') {
      await cp(join(root, 'tests/agents/fixtures/sdd-sample'), join(checkout, 'specs/sample'), { recursive: true });
      for (const name of ['agent-context-ticket.mjs', 'planning-ticket-ledger.mjs']) {
        await cp(join(root, 'scripts/agents', name), join(checkout, 'scripts/agents', name));
      }
      const brief = success(run(current, ['assignment', '--ticket', ticket]));
      assert.match(brief, /Dependency ready: yes/);
      assert.match(brief, /coordinator.*owned paths/i);
      declared.push(ticket, 'specs/sample/contracts/decisions.md');
    }
    const identity = ['--owner', 'worker', '--task', mode];
    const task = (command, ...args) => spawnSync(process.execPath,
      [join(root, 'scripts/agents/active-task.mjs'), command, ...identity, ...args, '--root', checkout],
      { cwd: checkout, encoding: 'utf8', windowsHide: true });
    success(task('start', '--role', 'worker', '--session', '2026-12-27/walkthrough',
      '--summary', 'Document local verification', '--next', 'Verify the changed page', '--owned-path', source));

    const capture = async () => writeFile(join(checkout, 'snapshot.json'), success(run(current, ['snapshot', '--files', ...declared])));
    const verify = () => run(current, ['verify', '--snapshot', 'snapshot.json']);
    await capture();
    const page = join(checkout, source);
    const before = await readFile(page, 'utf8');
    assert.doesNotMatch(before, /Local verification completed/);
    await writeFile(page, before + '\nLocal verification completed\n');
    assert.match(await readFile(page, 'utf8'), /Local verification completed/);
    assert.equal(verify().status, 1);
    await capture();
    success(verify());
    success(task('handoff', '--result', 'Verified the local page and refreshed the snapshot'));
    assert.equal(JSON.parse(success(task('verify-handoff'))).verified, true);
    await writeFile(page, before);
    assert.equal(task('verify-handoff').status, 1);
    assert.equal(git(checkout, ['remote']), '');
  });
}
