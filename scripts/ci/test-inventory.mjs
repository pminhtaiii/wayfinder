import { redactSensitive } from '../../tests/smoke/helpers/test-utils.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));

function execute(command, args, cwd = root, env = {}, timeout = 120000) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Search independently of package scripts, suite manifests and framework filters.
export function discover() {
  const files = execute('git', ['ls-files', '-co', '--exclude-standard', '-z']).split('\0');
  return [...new Set(files)].sort().flatMap((file) => {
    if (!/\.(?:[mc]?[jt]sx?|py)$/.test(file)) return [];
    if (
      !/(?:^|\/)test_[^/]+\.py$|_test\.py$|\.(?:unit|pipeline|spec|test|e2e|e2e-spec)\.[mc]?[jt]sx?$/.test(
        file,
      )
    )
      return [];
    const text = read(file);
    const ids = [];
    const skipped = [];
    let suite;
    for (const [i, line] of text.split('\n').entries()) {
      if (/^\S/.test(line)) suite = line.match(/^class (Test\w*)\b/)?.[1];
      const py = line.match(/^(\s*)(?:async )?def (test_\w+)\s*\(/);
      if (py && (suite || !py[1])) ids.push([suite, py[2]].filter(Boolean).join('::'));
      if (/^\s*(?:test|it)(?:\.(?:only|skip|fixme|each))?\s*\(/.test(line))
        ids.push(file + ':' + (i + 1));
      if (/^\s*(?:(?:test|describe|it)(?:\.describe)?\.skip\(|@pytest\.mark\.skip\b)/.test(line))
        skipped.push(i + 1);
    }
    if (!ids.length && file.endsWith('.e2e.mjs')) ids.push(file);
    return [{ file, ids, skipped }];
  });
}

function approved(issue, rules, today) {
  return rules.find(
    (rule) =>
      issue.kind === rule.kind &&
      issue.file &&
      rule.file === issue.file &&
      rule.owner?.trim() &&
      rule.reason?.trim() &&
      rule.expiry > today &&
      /^\d{4}-\d{2}-\d{2}$/.test(rule.expiry) &&
      JSON.stringify(issue.commands) === JSON.stringify(rule.commands) &&
      JSON.stringify(issue.lines) === JSON.stringify(rule.lines) &&
      JSON.stringify(issue.ids) === JSON.stringify(rule.ids),
  );
}

export function compareInventory(
  sources,
  selections,
  exceptions = [],
  today = new Date().toISOString().slice(0, 10),
) {
  const issues = [];
  const accepted = [];
  function flag(issue) {
    const rule = approved(issue, exceptions, today);
    if (rule) accepted.push(rule);
    else issues.push(issue);
  }
  for (const { command, files, events } of selections) {
    if (!files.length || !events.length) flag({ kind: 'empty', command });
  }
  for (const rule of exceptions) {
    if (rule.expiry <= today) issues.push({ kind: 'expired', file: rule.file });
  }
  const tests = sources.map((source) => {
    const { file, skipped = [] } = source;
    const matches = selections
      .filter((row) => row.events.length)
      .flatMap(({ command, events, files }) =>
        files
          .filter((entry) => entry.file === file)
          .map(({ ids, sourceIds }) =>
            sourceIds ? { command, events, ids, sourceIds } : { command, events, ids },
          ),
      );
    if (!matches.length) flag({ kind: 'orphan', file });
    const collected = new Set(matches.flatMap(({ ids, sourceIds }) => sourceIds ?? ids));
    const missing = source.ids.filter((id) => !collected.has(id));
    if (matches.length && (missing.length || matches.some(({ ids }) => !ids.length)))
      flag({ kind: 'uncollected', file, ids: missing });
    if (skipped.length) flag({ kind: 'skip', file, lines: skipped });
    const overlap = matches.filter((a, i) =>
      matches.some(
        (b, j) =>
          i !== j &&
          a.events.some((event) => b.events.includes(event)) &&
          a.ids.some((id) => b.ids.includes(id)),
      ),
    );
    if (overlap.length)
      flag({ kind: 'overlap', file, commands: overlap.map((row) => row.command) });
    return { ...source, selections: matches };
  });
  return { tests, issues, accepted };
}

// Extract the event guards used in this repository, including folded job
// conditions. A successful dependency is possible only on its selected events.
function eligibleEvents(events, block, disabled) {
  const guard = block.match(/^ *if: ([>|]-?(?:\n {6,}.*)*|.*)/m)?.[1] ?? '';
  const required = guard.match(/github\.event_name == '(\w+)'/)?.[1];
  const excluded = guard.match(/github\.event_name != '(\w+)'/)?.[1];
  const selectors = [...guard.matchAll(/needs\.detect-changes\.outputs\.(\w+) == 'true'/g)];
  return events.filter((event) => {
    if (event === excluded || (required && required !== event)) return false;
    // The runtime workflow disables all three service selectors on schedule.
    // The shared smoke job accepts any of them. Security runs independently.
    return (
      event !== 'schedule' || !selectors.length || selectors.some(([, name]) => !disabled.has(name))
    );
  });
}

export function workflowSelections(yaml) {
  const text = yaml.replaceAll('\r\n', '\n');
  const events = [...text.matchAll(/^  (push|pull_request|schedule|workflow_dispatch):/gm)].map(
    ([, event]) => event,
  );
  const disabled = new Set(
    [...text.matchAll(/^      (\w+): .*github\.event_name == 'schedule' && 'false'/gm)].map(
      ([, name]) => name,
    ),
  );
  const jobs = text.split(/^jobs:\n/m)[1] ?? '';
  return jobs
    .split(/^  [\w-]+:\n/m)
    .slice(1)
    .flatMap((job) => {
      const [header, steps = ''] = job.split(/^    steps:\n/m);
      const selected = eligibleEvents(events, header, disabled);
      return steps
        .split(/^      - /m)
        .slice(1)
        .flatMap((step) => {
          const run = step.match(/^ *run: ([>|]-?(?:\n {10,}.*)*|.*)/m);
          if (!run) return [];
          const commands = run[1].split('\n').map((line) => line.trim());
          return [{ events: eligibleEvents(selected, step, disabled), commands }];
        });
    });
}

function workflows() {
  const files = execute('git', ['ls-files', '.github/workflows/*.yml', '.github/workflows/*.yaml']);
  return files
    .trim()
    .split(/\r?\n/)
    .flatMap((file) => workflowSelections(read(file)));
}

function nodePaths(script, dir, sources) {
  // Node has no list-only switch. Expand the package command independently,
  // without importing test modules or running their top-level side effects.
  const args = script.split(/\s+--test\s+/)[1];
  if (!args) throw Error('Missing Node test selection');
  const selected = new Set();
  for (const token of args.split(/\s+/)) {
    const path = (dir ? dir + '/' : '') + token.replace(/^dist\/(.+)\.js$/, 'src/$1.ts');
    if (!path.includes('*')) selected.add(path);
    else {
      const [base, suffix] = path.split('*');
      if (!base.endsWith('/')) throw Error('Unsupported test glob');
      for (const name of readdirSync(resolve(root, base))) {
        if (name.endsWith(suffix)) selected.add(base + name);
      }
    }
  }
  return sources.filter(({ file }) => selected.has(file));
}

function jestFiles({ jest, paths }, sources, live) {
  const config = json('apps/api/' + jest);
  const cwd = resolve(root, 'apps/api');
  const selected = paths?.map((file) => 'test/' + file) ?? [];
  if (live) {
    const args = [
      'node_modules/jest/bin/jest.js',
      '--config',
      jest,
      '--listTests',
      '--json',
      '--runInBand',
    ];
    if (selected.length) args.push('--runTestsByPath', ...selected);
    const files = JSON.parse(execute(process.execPath, args, cwd, {}, 300000));
    const listed = files.map((file) => relative(root, file).replaceAll('\\', '/'));
    return sources.filter(({ file }) => listed.includes(file));
  }
  const base = relative(root, resolve(cwd, jest, '..', config.rootDir)).replaceAll('\\', '/') + '/';
  return sources.filter(({ file }) => {
    if (!file.startsWith(base)) return false;
    if (selected.length && !selected.includes(file.slice('apps/api/'.length))) return false;
    if (config.testPathIgnorePatterns?.some((pattern) => new RegExp(pattern).test(file)))
      return false;
    return config.testRegex
      ? new RegExp(config.testRegex).test('/' + file)
      : config.testMatch?.includes('<rootDir>/' + file.slice(base.length));
  });
}

// Collection never starts browsers or services. Use synthetic loopback settings
// for config guards and keep framework output (including environment) private.
function browserFiles({ playwright, match, lane, command }, sources, live) {
  if (command.includes('test:checkout')) {
    const checkout = json('apps/web/package.json').scripts['test:checkout'];
    if (!checkout.split(/\s+/).includes('--config=' + playwright))
      throw Error('Checkout collection differs from workflow');
  }
  const names = lane ? Object.keys(json('scripts/ci/e2e-journeys.json')[lane]) : [];
  if (!live)
    return sources.filter(({ file }) => {
      const local = file.replace(/^apps\/web\/tests\//, '');
      return local !== file && (lane ? names.includes(local) : new RegExp(match).test(local));
    });
  const args = [
    'node_modules/@playwright/test/cli.js',
    'test',
    '--list',
    '--reporter=json',
    '--config=' + playwright,
  ];
  if (lane) args.push(...names.map((name) => name.split('/').pop()));
  else if (match === 'characterization/') args.push('tests/characterization/');
  const env = {
    QUALITY_LANE: lane ?? '',
    QUALITY_032: 'true',
    T093_REAL_FLOW: lane ? 'true' : 'false',
    PLAYWRIGHT_FRONTEND_ONLY: lane ? 'false' : 'true',
    FULFILLMENT_ACCEPTANCE_RUN: 'inventory',
    FULFILLMENT_OUTPUT: resolve(root, '.agent-work/inventory-output'),
    DATABASE_URL: 'postgresql://postgres:' + 'a'.repeat(48) + '@127.0.0.1:1/quality032',
    REDIS_URL: 'redis://127.0.0.1:1/1',
  };
  const report = JSON.parse(
    execute(process.execPath, args, resolve(root, 'apps/web'), env, 300000),
  );
  return playwrightSelection(report);
}

// Test factories can register many cases from one helper line. Playwright's
// outer suite identifies the selected spec. Keep the registration location
// separate so a helper cannot accidentally satisfy an unrelated source line.
export function playwrightSelection(report) {
  const path = (name) => relative(root, resolve(report.config.rootDir, name)).replaceAll('\\', '/');
  return report.suites.map((suite) => {
    const file = path(suite.file);
    const ids = [];
    const sourceIds = [];
    function visit(current) {
      for (const spec of current.specs ?? []) {
        ids.push(spec.id);
        sourceIds.push(path(spec.file) + ':' + spec.line);
      }
      current.suites?.forEach(visit);
    }
    visit(suite);
    return { file, ids, sourceIds };
  });
}

function pythonFiles(marker, sources, live) {
  if (!live)
    return sources.filter(
      ({ file }) =>
        file.startsWith('apps/agent/tests/') &&
        (marker === 'redis_integration') === read(file).includes('redis_integration'),
    );
  // Require the already-synced workspace environment. No uv wrapper or
  // installation subprocess survives a cold collection timeout.
  const python = resolve(
    root,
    process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python',
  );
  if (!existsSync(python)) throw Error('Run uv sync --locked --package agent before collection');
  const listing = execute(
    python,
    ['-m', 'pytest', 'apps/agent/tests', '--collect-only', '-q', '-o', 'addopts=', '-m', marker],
    root,
    { PYTHONUTF8: '1' },
    900000,
  );
  const files = new Map();
  for (const line of listing.split(/\r?\n/)) {
    const [path, ...id] = line.replaceAll('\\', '/').split('::');
    if (!id.length || !path.endsWith('.py')) continue;
    const file = path.startsWith('apps/') ? path : 'apps/agent/' + path;
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(id.join('::'));
  }
  return [...files].map(([file, ids]) => ({
    file,
    ids,
    sourceIds: ids.map((id) => id.split('[')[0]),
  }));
}

function select(rule, sources, live) {
  if (rule.files) return sources.filter(({ file }) => rule.files.includes(file));
  if (rule.node) {
    const script = json((rule.dir ? rule.dir + '/' : '') + 'package.json').scripts[rule.node];
    return nodePaths(script, rule.dir, sources);
  }
  if (rule.routes)
    return sources.filter(
      ({ file }) =>
        (file.startsWith('apps/web/app/') || file === 'apps/web/tests/payment-actions.unit.ts') &&
        read(file).includes('node:test'),
    );
  if (rule.smoke) {
    const script = read('scripts/ci/run-smoke-sanity.mjs');
    return sources.filter(
      ({ file }) =>
        file.startsWith('tests/smoke/') && script.includes("'" + file.split('/').pop() + "'"),
    );
  }
  if (rule.jest) return jestFiles(rule, sources, live);
  if (rule.playwright) return browserFiles(rule, sources, live);
  if (rule.pytest) return pythonFiles(rule.pytest, sources, live);
  throw Error('Unsupported selector');
}

export function inventory(live = false) {
  const policy = json('scripts/ci/test-inventory.json');
  const sources = discover();
  const pipelines = workflows();
  const direct = pipelines.flatMap(({ commands }) =>
    commands.filter((cmd) => cmd.startsWith('node --test ')),
  );
  const rules = [...policy.selectors, ...new Set(direct)].map((rule) =>
    typeof rule === 'string' ? { command: rule, files: rule.split(' ').slice(2) } : rule,
  );
  const failures = [];
  const selections = rules.map((rule) => {
    const { command } = rule;
    const events = [
      ...new Set(pipelines.filter((p) => p.commands.includes(command)).flatMap((p) => p.events)),
    ];
    try {
      return { command, events, files: select(rule, sources, live) };
    } catch {
      failures.push({ kind: 'collection-failed', command, config: rule.jest ?? rule.playwright });
      return { command, events, files: [] };
    }
  });
  const report = compareInventory(sources, selections, policy.exceptions);
  report.issues.push(...failures);
  return { mode: live ? 'collected' : 'source-estimate', ...report };
}

// Detailed inventory stays in process. Only fixed keys and counts may reach CI.
export function inventorySummary(collect, strict = false) {
  try {
    const { tests, issues, accepted } = collect();
    const counts = { files: tests.length, issues: issues.length, accepted: accepted.length };
    for (const name of [
      'orphan',
      'empty',
      'overlap',
      'skip',
      'expired',
      'uncollected',
      'collection-failed',
    ]) {
      counts[name] = issues.filter(({ kind }) => kind === name).length;
    }
    return {
      output: redactSensitive(JSON.stringify(counts)),
      exitCode: counts['collection-failed'] || (strict && issues.length) ? 1 : 0,
    };
  } catch {
    return { output: redactSensitive(JSON.stringify({ 'collection-failed': 1 })), exitCode: 1 };
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const summary = inventorySummary(
    () => inventory(process.argv.includes('--collect')),
    process.argv.includes('--strict'),
  );
  console.log(summary.output);
  process.exitCode = summary.exitCode;
}
