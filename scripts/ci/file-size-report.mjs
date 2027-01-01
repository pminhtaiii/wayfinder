import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { classifyFile, sizeSeverity } from './file-size-policy.mjs';

const actions = {
  quiet: 'No size action needed.',
  advisory: 'Plan a split by responsibility before the next change.',
  blocker: 'Split by responsibility before staging.',
  warning: 'Group tests by observable behavior without deleting coverage.',
};

function git(args, options = {}) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options });
}

function headSizes(root) {
  const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, windowsHide: true });
  const sizes = new Map();
  if (head.status === 1) return sizes;
  if (head.status !== 0) throw new Error('Cannot resolve HEAD.');
  const tree = git(['ls-tree', '-rlz', head.stdout.toString().trim()], { cwd: root });
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, , , size] = entry.slice(0, tab).split(/\s+/);
    if (mode !== '100644' && mode !== '100755') continue;
    if (!/^\d+$/.test(size)) throw new Error('Cannot read HEAD blob size.');
    sizes.set(entry.slice(tab + 1), Number(size));
  }
  return sizes;
}

function describe(head, path, bytes, binary) {
  const policy = classifyFile(path, head.has(path) ? 'M' : 'A', binary);
  const severity = sizeSeverity(policy, bytes);
  const growth = bytes - (head.get(path) ?? 0);
  return { path, bytes, growth, ...policy, severity, action: policy.reason ?? actions[severity] };
}

function workingFile(root, head, input) {
  const file = resolve(input);
  const name = relative(root, file);
  if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name) ||
      !lstatSync(file).isFile() || relative(realpathSync(file), file)) {
    throw new Error(`Expected a regular file inside this checkout: ${input}`);
  }
  const bytes = readFileSync(file);
  return describe(head, name.split(sep).join('/'), bytes.length, bytes.includes(0));
}

function indexEntries(root) {
  const format = '%(objectmode) %(objectname) %(objectsize) %(stage)%x09%(path)';
  const raw = git(['ls-files', '-z', '--format=' + format], { cwd: root });
  const entries = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, oid, size, stage] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (tab < 0 || stage !== '0') throw new Error(`Invalid or unmerged index entry: ${path}`);
    if (mode !== '100644' && mode !== '100755') continue;
    if (!/^\d+$/.test(size)) throw new Error(`Cannot read index blob: ${path}`);
    entries.push({ path, oid, bytes: Number(size) });
  }
  return entries;
}

// Scan the entire blob for NULs, even after Git's usual binary detection window.
// Bound each Git batch by total payload or the size of one larger file.
function indexFiles(root, head) {
  const entries = indexEntries(root);
  const files = [];
  while (files.length < entries.length) {
    const start = files.length;
    let end = start;
    let length = 0;
    do {
      length += entries[end++].bytes + 128; // Includes room for the Git header and trailing LF.
    } while (end < entries.length && length + entries[end].bytes < 8 * 1024 * 1024);
    const batch = entries.slice(start, end);
    const input = batch.map(entry => entry.oid + '\n').join('');
    const data = git(['cat-file', '--batch'], { cwd: root, encoding: null, maxBuffer: length, input });
    let offset = 0;
    for (const { path, oid, bytes } of batch) {
      const header = `${oid} blob ${bytes}\n`;
      const body = offset + header.length;
      if (data.toString('ascii', offset, body) !== header || data[body + bytes] !== 10) {
        throw new Error(`Cannot read index blob: ${path}`);
      }
      files.push(describe(head, path, bytes, data.subarray(body, body + bytes).includes(0)));
      offset = body + bytes + 1;
    }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function inventory(files) {
  const category = { context: 0, implementation: 0, test: 0, excluded: 0 };
  const severity = { quiet: 0, advisory: 0, blocker: 0, warning: 0, excluded: 0 };
  for (const file of files) {
    category[file.category]++;
    severity[file.severity]++;
  }
  return { source: 'index', files, counts: { category, severity } };
}

function print(files, label) {
  console.log(label);
  for (const { path, bytes, growth, category, limit, severity, action } of files) {
    const delta = growth >= 0 ? '+' + growth : growth;
    const detail = limit === null ? action : `${category} limit ${limit}. ${action}`;
    console.log(`${severity} ${JSON.stringify(path)} ${bytes} bytes (${delta} vs HEAD) ${detail}`);
  }
}

function main(args) {
  if (args[0] === '--') args.shift();
  const tracked = args[0] === '--tracked';
  const json = tracked && args[1] === '--json';
  if (tracked ? args.length !== (json ? 2 : 1) : !args.length || args.some(arg => !arg || arg.startsWith('-'))) {
    throw new Error('Usage: pnpm run check:file-size -- <paths...> | --tracked [--json]');
  }
  const root = git(['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
  const head = headSizes(root);
  if (tracked) {
    const files = indexFiles(root, head);
    if (json) console.log(JSON.stringify(inventory(files)));
    else {
      const findings = files.filter(({ severity }) => severity !== 'quiet' && severity !== 'excluded');
      print(findings, 'Index measurements including unchanged files and exact merge reuse');
    }
    return;
  }
  print(args.map(path => workingFile(root, head, path)), 'Working tree estimates (before Git filters)');
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
