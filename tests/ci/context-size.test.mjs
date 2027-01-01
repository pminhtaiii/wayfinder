import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../../scripts/ci/check-context.mjs', import.meta.url));

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'context-size-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const put = (file, content) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  const check = () => spawnSync(process.execPath, [checker, '--root', cwd], { cwd, encoding: 'utf8' });
  git('init', '--quiet');
  put('AGENTS.md', '[Start](context/README.md)');
  put('context/contract.json', JSON.stringify({ requiredDocuments: ['context/README.md'] }));
  put('context/README.md', '# Index');
  return { put, git, check };
}

test('the full index includes unchanged optional context files and ignores working bytes', t => {
  const { put, git, check } = checkout(t);
  const page = 'context/guides/optional page.md';
  put('.gitattributes', '*.md text eol=lf');
  put(page, 'a\r\n'.repeat(10_000));
  put('other/context/file.txt', 'x'.repeat(20_001));
  git('add', '.');
  const exact = check();
  assert.equal(exact.status, 0, exact.stderr);

  put(page, 'a\r\n'.repeat(10_000) + 'x');
  git('add', page);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  put(page, 'shorter unstaged edit');
  const over = check();
  assert.equal(over.status, 1, over.stdout);
  assert.match(over.stderr, /context\/guides\/optional page\.md.*20001.*20000/);
});


test('no test, generated, binary or lockfile exception overrides context', t => {
  const { put, git, check } = checkout(t);
  const paths = [
    'context/tests/case.spec.ts',
    'context/deep/rules.generated.json',
    'context/pnpm-lock.yaml',
    'context/binary.dat',
  ];
  for (const bytes of [20_000, 20_001]) {
    for (const path of paths) put(path, Buffer.alloc(bytes, path.endsWith('.dat') ? 0 : 97));
    git('add', '.');
    const result = check();
    if (bytes === 20_000) {
      assert.equal(result.status, 0, result.stderr);
    } else {
      assert.equal(result.status, 1, result.stdout);
      for (const path of paths) assert.ok(result.stderr.includes(path), result.stderr);
    }
  }
});

test('a missing indexed blob fails closed', t => {
  const { put, git, check } = checkout(t);
  put('context/lost.txt', 'still readable in the worktree');
  git('add', '.');
  const oid = git('rev-parse', ':context/lost.txt');
  git('update-index', '--cacheinfo', `100644,${'1'.repeat(oid.length)},context/lost.txt`);
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /lost\.txt|object|blob/i);
});

test('required pages and broken Markdown routes still fail independently of size', t => {
  const { put, git, check } = checkout(t);
  put('context/contract.json', JSON.stringify({ requiredDocuments: ['context/planning.md'] }));
  put('context/README.md', '[Standards](missing.md)');
  git('add', '.');
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /required document missing: context\/planning\.md/);
  assert.match(result.stderr, /context\/README\.md:1: missing\.md/);
});

test('planning and shared standards remain one link away from the context index', () => {
  const page = readFileSync(new URL('../../context/README.md', import.meta.url), 'utf8');
  assert.match(page, /\[[^\]]+\]\(planning\.md\)/);
  assert.match(page, /\[[^\]]+\]\(code-standards\.md\)/);
});
