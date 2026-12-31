import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/agents/agent-context.mjs', import.meta.url));
const noise = '// unrelated-sentinel ' + 'x'.repeat(32768) + ' function fake() {}\n';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'source checkout '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  function track(path, body) {
    writeFileSync(join(root, path), body);
    git('add', '--', path);
  }
  function run(status, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args, '--root', root], { cwd: root });
    assert.ifError(result.error);
    assert.ok(result.stdout.length + result.stderr.length <= 4096);
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    assert.doesNotMatch(stdout + stderr, /unrelated-sentinel/);
    assert.equal(result.status, status, stderr);
    return { stdout, stderr };
  }
  return { root, track, run };
}

test('documented source commands bypass package banners and preserve a full 4096-byte symbol', t => {
  const command = 'node scripts/agents/agent-context.mjs';
  for (const path of ['context/workflow.md', 'specs/035-agent-context-efficiency/tickets/01-source.md']) {
    const guide = readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
    assert.ok(guide.includes(command + ' outline <path>'), path);
    assert.ok(guide.includes(command + ' symbol <path> <name>'), path);
  }

  const { track, run } = fixture(t);
  const source = 'function full() {'.padEnd(4095, ' ') + '}';
  track('full.ts', noise + source);
  assert.deepEqual(run(0, 'symbol', 'full.ts', 'full'), { stdout: source, stderr: '' });
});

test('outline lists top-level declarations and methods in source order with inclusive ranges', t => {
  const { track, run } = fixture(t);
  for (const path of ['a.ts', 'a file.tsx', 'a.mjs']) {
    track(path, noise + [
      'const text = "class Bogus {}";',
      'export class Flight {',
      '  async book() {',
      '    function nested() {}',
      '  }',
      '}',
      'export function find() {}',
    ].join('\n'));
    assert.deepEqual(run(0, 'outline', path), {
      stdout: '3-7 class Flight\n4-6 method Flight.book\n8-8 function find\n',
      stderr: '',
    });
  }
});

test('symbol returns exact qualified declarations and reports ambiguous locations', t => {
  const { track, run } = fixture(t);
  const method = 'async book() {\r\n    return 1;\r\n  }';
  track('a.ts', noise + 'class Flight { ' + method + ' }\nclass Trip { book() {} }\nfunction dup() {}\nfunction dup() {}');
  assert.deepEqual(run(0, 'symbol', 'a.ts', 'Flight.book'), { stdout: method, stderr: '' });
  assert.match(run(1, 'symbol', 'a.ts', 'missing').stderr, /not found/i);
  assert.match(run(1, 'symbol', 'a.ts', 'book').stderr, /Flight.book[\s\S]*Trip.book/);
  const result = run(1, 'symbol', 'a.ts', 'dup');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /ambiguous[\s\S]*6-6[\s\S]*7-7/i);
});

test('pages preserve long Unicode lines and reject changed files and queries', t => {
  const { track, run } = fixture(t);
  const body = 'function large() { return "' + '\u{1f680}'.repeat(2100) + '"; }';
  track('a.ts', noise + body);
  const query = ['symbol', 'a.ts', 'large'];
  let page = run(0, ...query);
  function next(result) {
    assert.match(result.stderr, /^--continue \S+\n$/);
    return result.stderr.trim().split(' ')[1];
  }
  const first = next(page);
  let text = page.stdout;
  while (page.stderr) {
    assert.ok(text.length < body.length);
    page = run(0, ...query, '--continue', next(page));
    assert.ok(page.stdout.length);
    text += page.stdout;
  }
  assert.equal(text, body);
  assert.match(run(1, 'outline', 'a.ts', '--continue', first).stderr, /continuation/i);
  track('a.ts', noise + body + '\n');
  assert.match(run(1, ...query, '--continue', first).stderr, /continuation/i);
});

test('refuses unsafe or unsupported sources without printing contents', t => {
  const { root, track, run } = fixture(t);
  const secret = 'function unrelated() { return "unrelated-sentinel"; }';
  track('safe.ts', secret);
  track('other.js', secret);
  track('binary.ts', secret + '\0');
  track('invalid.ts', Buffer.concat([Buffer.from(secret), Buffer.from([255])]));
  writeFileSync(join(root, 'local.ts'), secret);
  for (const path of ['local.ts', 'other.js', 'binary.ts', 'invalid.ts', 'x/../safe.ts', join(root, 'safe.ts')]) {
    assert.equal(run(1, 'symbol', path, 'unrelated').stdout, '');
  }
  assert.equal(run(1, 'outline', '--' + 'x'.repeat(5000)).stdout, '');
});

test('refuses a tracked path redirected through a directory link', t => {
  const { root, track, run } = fixture(t);
  mkdirSync(join(root, 'src'));
  track('src/a.ts', 'function hidden() { return "unrelated-sentinel"; }');
  renameSync(join(root, 'src'), join(root, 'target'));
  symlinkSync(join(root, 'target'), join(root, 'src'), 'junction');
  assert.equal(run(1, 'symbol', 'src/a.ts', 'hidden').stdout, '');
});
