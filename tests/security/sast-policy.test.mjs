import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runSastScan } from '../../scripts/security/run-sast.mjs';

const file = 'app/card.tsx';
const config = fileURLToPath(new URL('./sast/guardrails.yml', import.meta.url));
const missing = () => ({ error: new Error('scanner unavailable') });
const report =
  (...results) =>
  () => ({
    status: results.length ? 1 : 0,
    stdout: JSON.stringify({ runs: [{ results }] }),
  });
const warning = {
  ruleId: 'example',
  message: { text: 'Check sample' },
  locations: [
    { physicalLocation: { artifactLocation: { uri: 'app\\card.tsx' }, region: { startLine: 7 } } },
  ],
  fingerprints: { 'matchBasedId/v1': ' fingerprint-7 ' },
};

function workspace(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'sast-policy-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  mkdirSync(join(rootDir, 'app'));
  const sample = (kind) =>
    copyFileSync(
      new URL('./sast/fixtures/html-interpolation.' + kind + '.tsx', import.meta.url),
      join(rootDir, file),
    );
  sample('safe');
  const scan = (options) =>
    runSastScan({
      rootDir,
      configs: [config],
      workspaces: ['app'],
      currentDate: '2026-09-10T00:00:00Z',
      execFn: missing,
      ...options,
    });
  return { rootDir, sample, scan };
}

test('diff compares the selected Git history and stops on an unknown base', (t) => {
  const { rootDir, sample, scan } = workspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  git('init', '--quiet');
  const commit = () => {
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      'sample',
    );
  };
  commit();
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  sample('unsafe');
  commit();
  for (const name of ['app/extra.ts', 'app/dist/output.ts', 'app/notes.md', 'other/main.ts']) {
    mkdirSync(dirname(join(rootDir, name)), { recursive: true });
    writeFileSync(join(rootDir, name), 'export {};\n');
  }
  commit();
  const compare = (diffBase) =>
    scan({
      mode: 'diff',
      diffBase,
      execFn: (cmd, args, opts) => (cmd === 'git' ? spawnSync(cmd, args, opts) : report()()),
    });
  const defaultScan = compare();
  assert.equal(defaultScan.exitCode, 0, defaultScan.errors.join('\n'));
  assert.deepEqual(defaultScan.targetResolution.files, [file, 'app/extra.ts']);
  assert.deepEqual(compare('HEAD~2...HEAD').targetResolution, defaultScan.targetResolution);
  assert.deepEqual(compare('HEAD~1...HEAD').targetResolution.files, ['app/extra.ts']);
  const failed = compare('unknown...HEAD');
  assert.equal(failed.exitCode, 1);
  assert.match(failed.errors[0], /Git Diff Error.*unknown/);
});

test('primary scan scopes matching, exceptions and invalid reports to one invocation', (t) => {
  const { rootDir, sample, scan } = workspace(t);
  sample('unsafe');
  const execFn = report(warning);
  const result = scan({ execFn });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.findings, [
    {
      ruleId: 'example',
      level: 'warning',
      severity: 'WARNING',
      file,
      startLine: 7,
      endLine: 7,
      message: 'Check sample',
      fingerprint: 'fingerprint-7',
      raw: warning,
    },
  ]);
  assert.deepEqual(result.unbaselinedFindings, result.findings);
  assert.deepEqual(result.errors, [
    '[SAST Violation] example (WARNING) at app/card.tsx:7: Check sample',
  ]);

  const entry = {
    id: 'EX-1',
    ruleId: 'example',
    file,
    line: 7,
    fingerprint: 'fingerprint-7',
    owner: 'security',
    rationale: 'Sample',
    compensatingControl: 'Review',
    createdAt: '2026-09-01T00:00:00Z',
    expiresAt: '2026-09-20T00:00:00Z',
  };
  function withException(exception) {
    writeFileSync(
      join(rootDir, 'exceptions.json'),
      JSON.stringify({ version: '1.0.0', exceptions: [exception] }),
    );
    return scan({ execFn, exceptions: 'exceptions.json' });
  }
  const accepted = withException(entry);
  assert.equal(accepted.exitCode, 0, accepted.errors.join('\n'));
  assert.equal(accepted.exceptedCount, 1);
  assert.equal(accepted.baselinedCount, 0);
  assert.deepEqual(scan({ execFn }).errors, result.errors);
  const expired = withException({ ...entry, expiresAt: '2026-09-09T00:00:00Z' });
  assert.equal(expired.exitCode, 1);
  assert.match(expired.errors.join('\n'), /expired/i);
  const malformed = withException({ ...entry, owner: '' });
  assert.equal(malformed.exitCode, 1);
  assert.match(malformed.errors.join('\n'), /required field: owner/);

  const invalid = scan({
    execFn: () => ({ status: 0, stdout: '{"runs":false}' }),
    allowAstFallback: true,
  });
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.errors[0], /SAST Parse Error/);
  sample('safe');
  const clean = scan({ execFn: report() });
  assert.equal(clean.exitCode, 0);
  assert.deepEqual(clean.findings, []);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.exceptedCount, 0);
});

test('missing scanner only uses eligible fallback and never carries findings into the next run', (t) => {
  const { rootDir, sample, scan } = workspace(t);
  sample('unsafe');
  for (const options of [{}, { strictScanner: true, allowAstFallback: true }]) {
    const failure = scan(options);
    assert.equal(failure.exitCode, 1);
    assert.match(failure.errors[0], /SAST Execution Error.*scanner unavailable/);
    assert.deepEqual(failure.findings, []);
  }
  const fallback = { allowAstFallback: true };
  const result = scan(fallback);
  assert.equal(result.exitCode, 1);
  const message = 'Unsafe HTML interpolation via dangerouslySetInnerHTML';
  assert.deepEqual(result.findings, [
    {
      ruleId: 'safe-html-interpolation',
      level: 'error',
      severity: 'ERROR',
      file,
      startLine: 11,
      endLine: 11,
      message,
      fingerprint: '88bf7e97fb2bac8c00424f44bc877d2f765f6a6512e2672f79ff624aeadfbd3e',
    },
  ]);
  assert.deepEqual(result.unbaselinedFindings, result.findings);
  assert.equal(result.exceptedCount, 0);
  assert.equal(result.baselinedCount, 0);
  assert.deepEqual(result.errors, [
    '[SAST Violation] safe-html-interpolation (ERROR) at app/card.tsx:11: ' + message,
  ]);
  writeFileSync(join(rootDir, file), 'const value = ;');
  const invalid = scan(fallback);
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.errors[0], /Syntax error in app\/card.tsx/);
  sample('safe');
  const clean = scan(fallback);
  assert.equal(clean.exitCode, 0);
  assert.deepEqual(clean.findings, []);
  assert.deepEqual(clean.errors, []);
});

test('baseline and exceptions cannot hide a protected rule even at warning level', (t) => {
  const { rootDir, scan } = workspace(t);
  const ruleId = 'no-llm-in-guardrails';
  const execFn = report({ ...warning, ruleId });
  const finding = { ruleId, file, line: 7, severity: 'WARNING' };
  writeFileSync(
    join(rootDir, 'baseline.json'),
    JSON.stringify({ version: '1.0.0', findings: [finding] }),
  );
  const exception = {
    id: 'EX-2',
    ...finding,
    owner: 'security',
    rationale: 'Example',
    compensatingControl: 'Review',
    createdAt: '2026-09-01T00:00:00Z',
    expiresAt: '2026-09-20T00:00:00Z',
  };
  writeFileSync(
    join(rootDir, 'exceptions.json'),
    JSON.stringify({ version: '1.0.0', exceptions: [exception] }),
  );
  for (const options of [{ baseline: 'baseline.json' }, { exceptions: 'exceptions.json' }]) {
    const result = scan({ execFn, ...options });
    assert.equal(result.exitCode, 1);
    assert.equal(result.unbaselinedFindings.length, 1);
    assert.equal(result.exceptedCount, 0);
    assert.equal(result.baselinedCount, 0);
    assert.match(result.errors.join('\n'), /Non-Bypassable Rule Violation/);
  }
});

test('CLI rejects an invalid mode before any scanner launch', () => {
  const cli = fileURLToPath(new URL('../../scripts/security/run-sast.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--mode', 'invalid'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid mode "invalid"/);
  assert.equal(result.stdout, '');
});
