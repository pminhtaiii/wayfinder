import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { nextRun, summarize } from '../../scripts/agents/campaign-run.mjs';

const save = (path, value) => writeFileSync(path, JSON.stringify(value));
const read = path => JSON.parse(readFileSync(path, 'utf8'));

function fixture(t) {
  const checkout = mkdtempSync(join(tmpdir(), 'booking-campaign-'));
  const store = join(checkout, '.agent-work');
  const featureDir = 'specs/031-demo';
  const tickets = join(checkout, featureDir, 'tickets');
  mkdirSync(tickets, { recursive: true });
  mkdirSync(store);
  writeFileSync(join(checkout, '.gitignore'), '.agent-work/\n');
  writeFileSync(join(checkout, 'source.txt'), 'original');
  const headings = ['Problem Statement', 'Solution', 'User Stories', 'Implementation Decisions', 'Testing Decisions', 'Out of Scope', 'Further Notes'];
  writeFileSync(join(checkout, featureDir, 'spec.md'), headings.map(title => '## ' + title).join('\n'));
  for (const id of ['01', '02', '03']) {
    const blocked = id === '03';
    writeFileSync(join(tickets, id + '-demo.md'), '# ' + id + ': Demo\n**Blocked by:** ' + (blocked ? '01' : 'None') + '\n**Status:** ' + (blocked ? 'pending-dependencies' : 'ready-for-agent'));
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=.disabled', ...args], { cwd: checkout, windowsHide: true, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--no-gpg-sign', '--quiet', '-m', 'fixture');
  const head = git('rev-parse', 'HEAD').trim();
  const config = { checkout, runsRoot: join(store, 'runs'), retainedRoot: join(store, 'retained'), baseProfile: join(store, 'profile.json'), rulesFile: join(store, 'rules.json') };
  const profile = { featureDir, assignments: [{ ticket: '01', ownedPaths: ['source.txt'], inputs: ['source.txt'] }] };
  save(config.baseProfile, profile);
  save(config.rulesFile, []);
  t.after(() => rmSync(checkout, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return { config, profile, head, git };
}

async function finished({ statusFile }) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const status = existsSync(statusFile) && read(statusFile);
    if (status.state === 'finished') {
      assert.equal(status.exitCode, 0);
      return;
    }
    await delay(50);
  }
  assert.fail('Campaign relay timed out');
}

test('preflight rejects stale commits, dirty work, blocked or repeated tickets and overlapping ownership', async t => {
  const { config, profile, head } = fixture(t);
  const start = () => nextRun(config, head, 'first');
  await assert.rejects(nextRun(config, '0'.repeat(40), 'first'), /commit-mismatch/);
  const source = join(config.checkout, 'source.txt');
  writeFileSync(source, 'dirty');
  await assert.rejects(start(), /checkout-dirty/);
  writeFileSync(source, 'original');
  for (const [ticket, message] of [['03', /ticket-not-ready/], ['01', /duplicate/], ['02', /overlapping-ownership/]]) {
    save(config.baseProfile, { ...profile, assignments: [...profile.assignments, { ticket, ownedPaths: ['source.txt'] }] });
    await assert.rejects(start(), message);
  }
  save(config.baseProfile, profile);
  const state = join(config.checkout, '.agent-work', 'state');
  mkdirSync(state);
  save(join(state, 'active-tasks.json'), [{ owner: 'worker', task: 'other', status: 'active', ownedPaths: ['source.txt'] }]);
  await assert.rejects(start(), /conflicts with active assignment/);
  assert.equal(existsSync(join(config.runsRoot, 'first')), false);
});

test('a real local relay prepares only ready handoffs and refuses stale inputs or altered evidence before retention', async t => {
  const { config, profile, head, git } = fixture(t);
  const launch = await nextRun(config, head, 'first');
  await finished(launch);
  await assert.rejects(nextRun(config, head, 'first'), /run-name-used/);
  await assert.rejects(nextRun(config, null, 'first', { resume: true }), /handoff-already-produced/);
  const evidence = join(launch.runRoot, 'evidence', 'campaign.json');
  const original = read(evidence);
  save(evidence, { ...original, head: 'forged' });
  await assert.rejects(summarize(config, 'first'), /evidence-mismatch/);
  save(evidence, original);
  save(config.baseProfile, { ...profile, assignments: [{ ticket: '02', ownedPaths: ['other.txt'] }] });
  await assert.rejects(summarize(config, 'first'), /stale-inputs/);
  save(config.baseProfile, profile);
  const result = await summarize(config, 'first');
  assert.equal(result.head, head);
  assert.deepEqual(result.assignments, [{ ticket: '01', ownedPaths: ['source.txt'] }]);
  assert.deepEqual(read(join(result.retained, 'campaign.json')), original);
  await assert.rejects(summarize(config, 'first'), /EEXIST/);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('branch', '--show-current').trim(), 'main');
});

test('a live run cannot be duplicated and an interrupted handoff may resume once', async t => {
  const { config, head } = fixture(t);
  const launch = await nextRun(config, head, 'interrupted');
  await finished(launch);
  const status = read(launch.statusFile);
  // Model an interruption before the exclusive handoff write.
  const evidence = join(launch.runRoot, 'evidence', 'campaign.json');
  renameSync(evidence, evidence + '.saved');
  save(launch.statusFile, { ...status, state: 'running', pid: process.pid });
  const resume = () => nextRun(config, null, 'interrupted', { resume: true });
  await assert.rejects(resume(), /earlier-relay-alive/);
  save(launch.statusFile, { ...status, state: 'finished', exitCode: 2 });
  await finished(await resume());
  await assert.rejects(resume(), /retry-exhausted/);
  assert.deepEqual(read(evidence), read(evidence + '.saved'));
  assert.equal((await summarize(config, 'interrupted')).state, 'prepared');
});
