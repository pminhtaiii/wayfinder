import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('scripts/agents/worker-brief.mjs');
const feature = 'specs/099-sample';
const ticket = feature + '/tickets/02-report.md';
const sibling = feature + '/tickets/01-data.md';
const body = `# 02: Report

**What to build:** Count rows.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Show totals
- [x] Keep blanks

## Ownership and verification

Covers story 1. Own src/report.mjs and tests/report.mjs.

Run \`node check.mjs\` with fixtures. UNRELATED`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'brief checkout '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (path, value) => writeFileSync(join(cwd, path), value);
  for (const dir of [feature + '/tickets', feature + '/contracts', '.agent-work/state'])
    mkdirSync(join(cwd, dir), { recursive: true });
  put(
    feature + '/spec.md',
    '## Problem Statement\n## Solution\n## User Stories\n## Implementation Decisions\n## Testing Decisions\n## Out of Scope\n## Further Notes\n' +
      'UNRELATED'.repeat(4096),
  );
  put(feature + '/contracts/decisions.md', 'UNRELATED decisions');
  put('.agent-work/state/active-tasks.json', 'UNRELATED registry');
  put('check.mjs', 'throw Error("UNRELATED execution")');
  const dependency = (status) =>
    put(sibling, `# 01: UNRELATED\n**Status:** ${status}\n**Blocked by:** None\nUNRELATED`);
  dependency('done');
  put(ticket, body);
  put(
    'deny.cjs',
    `
    const deny = () => process.exit(79);
    require('node:net').Socket.prototype.connect = deny;
    require('node:child_process').ChildProcess.prototype.spawn = deny;
    globalThis.fetch = deny;
  `,
  );
  function run(path = ticket, success = true) {
    const result = spawnSync(
      process.execPath,
      ['--require', './deny.cjs', '--permission', '--allow-fs-read=*', cli, '--ticket', path],
      {
        cwd,
        env: { ...process.env, TEST_SECRET: 'UNRELATED environment' },
      },
    );
    assert.ifError(result.error);
    const output = Buffer.concat([result.stdout, result.stderr]);
    assert.ok(output.length <= 4096);
    assert.doesNotMatch(output.toString(), /UNRELATED|ERR_ACCESS_DENIED/);
    assert.equal(result.status, success ? 0 : 1, output.toString());
    assert.equal(
      readFileSync(join(cwd, '.agent-work/state/active-tasks.json'), 'utf8'),
      'UNRELATED registry',
    );
    return output.toString();
  }
  return { cwd, put, run, dependency };
}

test('ready brief contains only assignment facts and reminds the worker to confirm authority', (t) => {
  const { run } = fixture(t);
  const brief = run();
  for (const fact of [
    '02',
    'ready-for-agent',
    'Count rows.',
    '- [ ] Show totals',
    '- [x] Keep blanks',
    'src/report.mjs',
    'tests/report.mjs',
    'node check.mjs',
    feature + '/spec.md',
    feature + '/contracts/decisions.md',
  ]) {
    assert.ok(brief.includes(fact), fact);
  }
  assert.ok(brief.includes('pnpm agent:context assignment --ticket ' + ticket));
  assert.match(brief, /confirm authorization and ownership/i);
});

test('reports unfinished dependencies independently of the recorded status', (t) => {
  const { run, dependency, put } = fixture(t);
  dependency('in-progress');
  put(ticket, body.replace('ready-for-agent', 'pending-dependencies'));
  assert.match(run(), /Status: pending-dependencies\nUnfinished blockers: 01/);
  dependency('done');
  assert.match(run(), /Status: pending-dependencies\nUnfinished blockers: None/);
  for (const status of ['in-progress', 'done']) {
    put(ticket, body.replace('ready-for-agent', status));
    const brief = run();
    assert.ok(brief.includes('Status: ' + status));
    assert.doesNotMatch(brief, /assign now|ready-for-agent|dispatch/i);
  }
});

test('rejects malformed ledgers and incomplete assignment fields', (t) => {
  const { run, put, cwd } = fixture(t);
  for (const missing of [
    'Count rows.',
    'src/report.mjs and tests/report.mjs',
    'node check.mjs',
    '# 02: Report',
    '**What to build:**',
    '- [ ] Show totals\n- [x] Keep blanks',
    '## Ownership and verification',
    'Own ',
    'Run ',
  ]) {
    put(ticket, body.replace(missing, ''));
    assert.match(run(ticket, false), /invalid ticket/i);
  }
  put(ticket, body);
  put(sibling, body);
  assert.match(run(ticket, false), /ledger/i);
  rmSync(join(cwd, feature, 'contracts/decisions.md'));
  assert.match(run(ticket, false), /decisions/i);
});

test('refuses absolute paths, traversal and symlinked ledger directories', (t) => {
  const { run, cwd } = fixture(t);
  for (const path of [
    resolve(cwd, ticket),
    ticket.replace('/tickets/', '/tickets/../tickets/'),
    '../' + ticket,
  ]) {
    assert.match(run(path, false), /unsafe/i);
  }
  symlinkSync(join(cwd, feature), join(cwd, 'specs/099-alias'), 'junction');
  assert.match(run('specs/099-alias/tickets/02-report.md', false), /unsafe/i);
});

test('accepts exactly 4096 UTF-8 bytes and redirects larger briefs to full assignment', (t) => {
  const { run, put } = fixture(t);
  const remaining = 4096 - Buffer.byteLength(run());
  const fill = 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
  put(ticket, body.replace('Count rows.', 'Count rows.' + fill));
  assert.equal(Buffer.byteLength(run()), 4096);
  put(ticket, body.replace('Count rows.', 'Count rows.' + fill + 'x'));
  assert.ok(run(ticket, false).includes('pnpm agent:context assignment --ticket ' + ticket));
});

test('keeps wrapped objectives, checklist qualifiers and owned paths', (t) => {
  const { put, run } = fixture(t);
  put(
    ticket,
    body
      .replace('Count rows.', 'Count rows\nfrom local files.')
      .replace('Show totals', 'Retain logs\n  only for synthetic fixtures.')
      .replace('and tests/report.mjs.', 'and\n  tests/report.mjs.')
      .replaceAll('\n', '\r\n'),
  );
  const brief = run();
  assert.match(brief, /- \[ \] Retain logs\s+only for synthetic fixtures\./);
  assert.match(brief, /Count rows\s+from local files\./);
  assert.match(brief, /src\/report\.mjs and\s+tests\/report\.mjs/);
});
