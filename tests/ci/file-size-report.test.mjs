import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const report = fileURLToPath(new URL('../../scripts/ci/file-size-report.mjs', import.meta.url));
const checker = fileURLToPath(new URL('../../scripts/ci/check-staged-file-size.mjs', import.meta.url));

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'size-report-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '--quiet');
  const put = (path, bytes) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), typeof bytes === 'number' ? 'x'.repeat(bytes) : bytes);
  };
  const run = (...args) => spawnSync(process.execPath, [report, ...args], { cwd, encoding: 'utf8' });
  const output = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { cwd, git, put, run, output };
}

test('working estimates accept the pnpm separator and use a zero baseline before the first commit', t => {
  const { put, output } = checkout(t);
  put('new code.ts', 18_000);
  const text = output('--', 'new code.ts');
  assert.match(text, /working.*estimate/i);
  assert.match(text, /advisory.*new code\.ts.*18000 bytes.*\+18000.*implementation.*20000/i);
});

test('requested paths show quiet sizes and exclusions while tracked text lists only findings', t => {
  const { put, git, output } = checkout(t);
  put('app.ts', 21_000);
  git('add', 'app.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  put('app.ts', 17_999);
  put('tests/data.json', 100);
  put('large.ts', 20_001);
  git('add', '.');

  const text = output('--', 'app.ts', 'tests/data.json');
  assert.match(text, /quiet.*app\.ts.*17999 bytes.*-3001 vs HEAD.*implementation limit 20000.*No size action/);
  assert.match(text, /excluded.*tests\/data\.json.*100 bytes.*\+100 vs HEAD.*test data/);
  assert.doesNotMatch(text, /limit null|large\.ts/);

  const tracked = output('--tracked');
  assert.match(tracked, /blocker.*large\.ts/);
  assert.doesNotMatch(tracked, /app\.ts|tests\/data\.json/);
});

test('index inventory reports exact boundaries, exclusions and signed growth independent of unstaged edits', t => {
  const { cwd, put, git, output } = checkout(t);
  put('app.ts', 21_000);
  put('tests/old.js', 20_001);
  put('docs/security/dependency-advisories.md', 21_001);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  git('mv', 'tests/old.js', 'moved.js');
  put('app.ts', 20_001);
  put('tests/helpers.py', 20_001);
  put('apps/web/tests/handoff-cookie.unit.mts', 20_001);
  put('tests/support/helper.cts', 20_001);
  put('tests/small.ts', 20_000);
  put('tests/data.json', 21_000);
  put('asset.dat', Buffer.from([1, 0]));
  for (const size of [17_999, 18_000, 20_000, 20_001]) {
    put(`context/tests/${size}.spec.ts`, Buffer.alloc(size));
    put(`code/${size}.ts`, size);
  }
  git('add', '.');
  put('app.ts', 18_000);
  const index = () => readFileSync(join(cwd, '.git/index'));
  const before = index();
  assert.match(output('app.ts'), /advisory.*18000 bytes.*-3000/);
  const json = output('--tracked', '--json');
  assert.equal(json, output('--', '--tracked', '--json'));
  assert.deepEqual(index(), before);
  const { source, files, counts } = JSON.parse(json);
  assert.equal(source, 'index');
  assert.deepEqual(files.map(file => file.path), git('ls-files', '-z').split('\0').filter(Boolean).sort());
  const byPath = new Map(files.map(file => [file.path, file]));
  for (const [size, severity] of [[17_999, 'quiet'], [18_000, 'advisory'], [20_000, 'advisory'], [20_001, 'blocker']]) {
    assert.equal(byPath.get(`context/tests/${size}.spec.ts`).severity, severity);
    assert.equal(byPath.get(`code/${size}.ts`).severity, severity);
  }
  assert.deepEqual(counts.category, { implementation: 7, context: 4, test: 4, excluded: 2 });
  assert.deepEqual(counts.severity, { quiet: 4, advisory: 4, warning: 3, blocker: 4, excluded: 2 });
  assert.equal(byPath.get('apps/web/tests/handoff-cookie.unit.mts').severity, 'warning');
  assert.equal(byPath.get('tests/support/helper.cts').severity, 'warning');
  assert.equal(byPath.get('tests/data.json').reason, 'test data');
  assert.equal(byPath.get('asset.dat').reason, 'binary');
  assert.equal(byPath.get('tests/small.ts').severity, 'quiet');
  assert.equal(byPath.get('docs/security/dependency-advisories.md').limit, 30_000);
  assert.equal(byPath.get('app.ts').growth, -999);
  assert.equal(byPath.get('moved.js').growth, 20_001);
  const hook = spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  assert.equal(hook.status, 1, hook.stderr);
  const [warnings, blockers] = hook.stderr.split('Staged implementation files exceed');
  for (const file of files) {
    const path = JSON.stringify(file.path);
    assert.equal(warnings.includes(path), file.severity === 'warning', path);
    assert.equal(blockers.includes(path), file.severity === 'blocker', path);
  }
});

test('bad arguments, missing working files and unreadable index blobs fail instead of reporting a clean scan', t => {
  const { git, run } = checkout(t);
  for (const args of [[], ['--json'], ['--tracked', 'extra'], ['--tracked', '--json', 'extra'], ['gone.ts'], ['.']]) {
    const result = run(...args);
    assert.equal(result.status, 1, String(args));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage|ENOENT|regular file/);
  }

  const oid = '1'.repeat(git('hash-object', '.git/config').trim().length);
  git('update-index', '--add', '--cacheinfo', `100644,${oid},missing.ts`);
  const error = run('--tracked', '--json');
  assert.equal(error.status, 1);
  assert.equal(error.stdout, '');
  assert.match(error.stderr, /missing\.ts|object|blob/i);
});
