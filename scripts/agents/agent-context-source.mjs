import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { git, resolveRoot, samePath } from './agent-context-common.mjs';

async function readSource(rootOption, path) {
  const parts = path.split(/[\\/]/);
  if (!/\.(?:tsx?|mjs)$/.test(path) || /[:\x00-\x1f]/.test(path) ||
      parts.some(part => !part || part === '..' || part === '.')) {
    throw new Error('Expected a repository-relative .ts, .tsx or .mjs path.');
  }
  try {
    const root = await resolveRoot(rootOption);
    if (!samePath(root, git(root, ['rev-parse', '--show-toplevel']))) throw new Error();
    const relative = parts.join('/');
    const tracked = git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', relative]);
    if (tracked !== relative + '\0') throw new Error();
    let file = root;
    for (const part of parts) {
      file = join(file, part);
      const info = await lstat(file);
      if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory())) throw new Error();
    }
    const bytes = await readFile(file);
    if (bytes.includes(0)) throw new Error();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Expected a tracked UTF-8 source file without symbolic links.');
  }
}

function declarations(file) {
  const entries = [];
  const line = offset => file.getLineAndCharacterOfPosition(offset).line + 1;
  function add(node, kind, name) {
    const range = `${line(node.getStart(file))}-${line(node.end - 1)}`;
    entries.push({ node, kind, name, range });
  }
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      add(statement, 'function', statement.name.text);
    }
    if (!ts.isClassDeclaration(statement) || !statement.name) continue;
    const owner = statement.name.text;
    add(statement, 'class', owner);
    for (const member of statement.members) {
      if (ts.isMethodDeclaration(member)) {
        add(member, 'method', `${owner}.${member.name.getText(file)}`);
      }
    }
  }
  return entries;
}

function describe(entry) {
  return `${entry.range} ${entry.kind} ${entry.name}\n`;
}

function page(text, query, continuation, stream) {
  const bytes = Buffer.from(text);
  const token = offset => {
    const hash = createHash('sha256').update(JSON.stringify(query)).update(String(offset));
    return `${offset}.${hash.digest('base64url')}`;
  };
  let start = 0;
  if (continuation !== undefined) {
    start = Number(continuation.split('.')[0]);
    if (!Number.isSafeInteger(start) || start <= 0 || start >= bytes.length ||
        (bytes[start] & 0xc0) === 0x80 || token(start) !== continuation) {
      throw new Error('Invalid or stale continuation. Restart the query.');
    }
  }
  let end = bytes.length;
  if (end - start > 4096) {
    // Reserve room for the continuation line including the decimal byte offset.
    end = start + 4020;
    while ((bytes[end] & 0xc0) === 0x80) end -= 1;
    process.stderr.write(`--continue ${token(end)}\n`);
  }
  stream.write(bytes.subarray(start, end));
}

function parseSource(mode, args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { root: { type: 'string' }, continue: { type: 'string' } },
    });
  } catch {
    throw new Error('Invalid source arguments. See --help.');
  }
  const { values, positionals } = parsed;
  if (positionals.length !== (mode === 'symbol' ? 2 : 1) || positionals.includes('')) {
    throw new Error('Expected a path and, for symbol, a name.');
  }
  return { path: positionals[0], name: positionals[1], values };
}

export async function sourceContext(mode, args) {
  const { path, name, values } = parseSource(mode, args);
  const text = await readSource(values.root, path);
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const entries = declarations(file);
  const query = [mode, path, name, text];
  if (mode === 'outline') {
    return page(entries.map(describe).join(''), query, values.continue, process.stdout);
  }
  const matches = entries.filter(entry => entry.name === name);
  if (matches.length === 1) {
    return page(matches[0].node.getText(file), query, values.continue, process.stdout);
  }
  const candidates = matches.length ? matches : entries.filter(entry => entry.name.endsWith(`.${name}`));
  if (!candidates.length) throw new Error('Symbol not found.');
  const reason = matches.length > 1 ? 'Ambiguous symbol.' : 'Use a qualified method name.';
  process.exitCode = 1;
  page(reason + '\n' + candidates.map(describe).join(''), query, values.continue, process.stderr);
}
