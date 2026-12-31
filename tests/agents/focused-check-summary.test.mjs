import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/agents/focused-check.mjs', import.meta.url));
const receipt = '.agent-work/session/check.json';
const input = 'input'.repeat(7000);
const noisy = [
  process.execPath,
  '-e',
  `require('node:fs').appendFileSync('.agent-work/marker', 'x');
   console.log('stdout-sentinel', 'A'.repeat(32768));
   console.error('stderr-sentinel', 'B'.repeat(32768), process.env.FIXTURE_VALUE);
   process.exitCode = Number(process.argv[2]);`,
  'argument-sentinel',
  '0',
];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'compact check '));
  t.after(() => rm(root, { recursive: true, force: true }));
  function git(...args) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }
  git('init', '--quiet', '--initial-branch=feat/compact');
  await writeFile(join(root, '.gitignore'), '.agent-work/\n');
  await writeFile(join(root, 'input.txt'), input);
  git('add', '.gitignore', 'input.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  return root;
}

function invoke(root, mode, command = noisy, expected = 0, env = {}) {
  const args = [cli, mode, '--compact', '--root', root, '--receipt', receipt, '--input', 'input.txt', '--', ...command];
  const result = spawnSync(process.execPath, args, {
    env: { ...process.env, FIXTURE_VALUE: 'environment-sentinel', ...env },
    windowsHide: true,
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.stdout.length + result.stderr.length <= 4096, true);
  const output = result.stdout.toString() + result.stderr.toString();
  assert.doesNotMatch(output, /sentinel|compact check|A{10}|B{10}/);
  assert.equal(result.status, expected, output);
  return JSON.parse(output);
}

test('compact run retains noisy streams and verifies without repeating the command', async t => {
  const root = await fixture(t);
  const run = invoke(root, 'run');
  assert.deepEqual(run, { status: 'CAPTURED', outcome: 'passed', exitCode: 0, log: receipt + '.log', outputOmitted: true });
  const log = await readFile(join(root, run.log), 'utf8');
  assert.match(log, /stdout-sentinel/);
  assert.match(log, /stderr-sentinel/);
  assert.match(log, /environment-sentinel/);
  assert.ok(log.includes('A'.repeat(32768)));
  assert.ok(log.includes('B'.repeat(32768)));
  assert.deepEqual(invoke(root, 'verify'), { ...run, status: 'REUSED' });
  assert.equal(await readFile(join(root, '.agent-work/marker'), 'utf8'), 'x');
});

test('a missing executable leaves an incomplete run without a child code', async t => {
  const root = await fixture(t);
  const report = invoke(root, 'run', [join(root, 'missing-sentinel.exe')], 1);
  assert.deepEqual(report, { status: 'INCOMPLETE', outcome: 'failed', exitCode: null, log: receipt + '.log', outputOmitted: true });
  assert.equal(JSON.parse(await readFile(join(root, receipt), 'utf8')).status, 'failed');
});

test('an interrupted gate reports incomplete even when the OS supplies a termination code', async t => {
  const root = await fixture(t);
  const command = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
  const report = invoke(root, 'run', command, 1, { WORKFLOW_GATE_TIMEOUT: '500' });
  assert.equal(report.status, 'INCOMPLETE');
  assert.equal(report.exitCode, null);
  assert.equal(JSON.parse(await readFile(join(root, receipt), 'utf8')).status, 'failed');
});

test('failed verification stays compact for changed inputs and altered logs', async t => {
  const root = await fixture(t);
  const run = invoke(root, 'run');
  await rm(join(root, 'input.txt'));
  const rejected = { status: 'INCOMPLETE', outcome: 'failed', exitCode: null, log: run.log, outputOmitted: true };
  assert.deepEqual(invoke(root, 'verify', noisy, 1), rejected);
  await writeFile(join(root, 'input.txt'), 'modified');
  assert.deepEqual(invoke(root, 'verify', noisy, 1), rejected);
  await writeFile(join(root, 'input.txt'), input);
  await writeFile(join(root, run.log), 'altered');
  assert.deepEqual(invoke(root, 'verify', noisy, 1), rejected);
  assert.equal(await readFile(join(root, '.agent-work/marker'), 'utf8'), 'x');
});

test('exit 7 remains visible without exposing command arguments, stdout, stderr or environment', async t => {
  const root = await fixture(t);
  const report = invoke(root, 'run', [...noisy.slice(0, -1), '7'], 1);
  assert.deepEqual(report, { status: 'CAPTURED', outcome: 'failed', exitCode: 7, log: receipt + '.log', outputOmitted: true });
  const log = await readFile(join(root, report.log), 'utf8');
  assert.match(log, /stdout-sentinel/);
  assert.match(log, /stderr-sentinel/);
});

test('compact parsing and path errors omit even oversized diagnostic details', () => {
  const invalid = 'sentinel'.repeat(700);
  for (const args of [['--unknown', invalid], ['--receipt', '../' + invalid, '--input', 'input.txt']]) {
    const result = spawnSync(process.execPath, [cli, 'run', '--compact', ...args, '--', ...noisy], { windowsHide: true });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.length + result.stderr.length <= 4096);
    assert.deepEqual(JSON.parse(result.stdout.toString() + result.stderr.toString()), {
      status: 'INCOMPLETE',
      outcome: 'failed',
      exitCode: null,
      outputOmitted: true,
    });
  }
});

test('a child --compact argument leaves the default focused-check report intact', async t => {
  const root = await fixture(t);
  const args = [cli, 'run', '--root', root, '--receipt', receipt, '--input', 'input.txt', '--', ...noisy, '--compact'];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.receipt, receipt);
  assert.equal(report.gate.exitCode, 0);
  assert.equal(JSON.parse(await readFile(join(root, receipt), 'utf8')).command.at(-1), '--compact');
});
