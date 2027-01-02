import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const focused = 'packages/shared/dist/types/flight-search.types.spec.js';

function execute(bin, args, root) {
  const capture = args[0] === '--version';
  return execFileSync(bin, args, {
    cwd: root,
    shell: process.platform === 'win32' && bin === 'pnpm',
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      PRISMA_SKIP_POSTINSTALL_GENERATE: '1',
      UV_PROJECT_ENVIRONMENT: join(root, '.venv'),
    },
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  })?.trim();
}

function fingerprint(root, paths, salt = '') {
  const hash = createHash('sha256').update(salt);
  function add(name) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw Error('Linked preparation input: ' + name);
    if (stat.isDirectory()) {
      for (const child of readdirSync(path).sort()) add(join(name, child));
    } else {
      hash.update(JSON.stringify([name, stat.size])).update(readFileSync(path));
    }
  }
  paths.forEach(add);
  return hash.digest('hex');
}

function checkOutputs(root) {
  for (const name of [
    '.agent-work',
    '.agent-work/workspace-inputs.json',
    '.venv',
    'node_modules',
    'apps/agent/node_modules',
    'node_modules/.prisma/client',
    'apps/api/node_modules/.prisma/client',
    'apps/api/node_modules',
    'apps/web/node_modules',
    'packages/shared/node_modules',
    'packages/shared/dist',
    focused,
  ]) {
    let path = root;
    for (const part of name.split('/')) {
      path = join(path, part);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
        throw Error('Linked workspace output: ' + name);
    }
  }
}

function checkPrismaDestination(root) {
  const api = createRequire(join(root, 'apps/api/package.json'));
  const client = realpathSync(api.resolve('@prisma/client'));
  if (!client.startsWith(root + sep)) throw Error('External Prisma package in API checkout');
  // pnpm links the package to its own node_modules under .pnpm.
  const modules = resolve(dirname(client), '../..');
  if (!modules.startsWith(root + sep)) throw Error('External Prisma output directory');
  const output = join(modules, '.prisma');
  for (const path of [output, join(output, 'client')]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Error('Linked Prisma output directory');
    }
  }
}

function localPrisma(root) {
  try {
    const api = createRequire(join(root, 'apps/api/package.json'));
    const client = api.resolve('@prisma/client');
    const generated = createRequire(client).resolve('.prisma/client/default');
    return [client, generated].every((path) => realpathSync(path).startsWith(root + sep));
  } catch {
    return false;
  }
}

export function prepareWorkspace({
  root,
  run = execute,
  python = false,
  nodeVersion = process.version,
}) {
  const started = performance.now();
  root = realpathSync(root);
  checkOutputs(root);
  let parentWorkspace = false;
  for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) {
      parentWorkspace = true;
      break;
    }
  }
  if (Number(nodeVersion.slice(1).split('.')[0]) < 20) throw Error('Node 20+ required');
  const pnpm = (...args) => run('pnpm', args, root);
  if (pnpm('--version') !== '10.34.5') throw Error('Run with pnpm 10.34.5 on PATH');
  if (python) {
    if (run('uv', ['--version'], root).split(' ')[1] !== '0.12.0')
      throw Error('Run with uv 0.12.0 on PATH');
    run('uv', ['sync', '--locked', '--package', 'agent', '--python', '3.11'], root);
  }
  const stamp = join(root, '.agent-work', 'workspace-inputs.json');
  const previous = existsSync(stamp) ? JSON.parse(readFileSync(stamp, 'utf8')) : {};
  const dependencies = fingerprint(
    root,
    [
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      'patches',
      'package.json',
      'apps/agent/package.json',
      'apps/api/package.json',
      'apps/web/package.json',
      'packages/shared/package.json',
    ],
    JSON.stringify([root, nodeVersion, process.platform, process.arch, '10.34.5']),
  );
  const shared = fingerprint(root, [
    'tsconfig.json',
    'packages/shared/tsconfig.json',
    'packages/shared/src',
  ]);
  const prisma = fingerprint(root, ['apps/api/prisma/schema.prisma']);
  const install =
    dependencies !== previous.dependencies || !existsSync(join(root, 'node_modules/.modules.yaml'));
  if (install) pnpm('install', '--frozen-lockfile');
  const build =
    install ||
    previous.shared !== shared ||
    ![focused, 'packages/shared/dist/index.js', 'packages/shared/dist/index.d.ts'].every((path) =>
      existsSync(join(root, path)),
    );
  if (build) pnpm('build:shared');
  if (
    !['index.js', 'index.d.ts'].every((name) =>
      existsSync(join(root, 'packages/shared/dist', name)),
    )
  ) {
    throw Error('Missing shared build outputs');
  }
  checkPrismaDestination(root);
  const generate = install || previous.prisma !== prisma || !localPrisma(root);
  if (generate) pnpm('--filter', '@api/backend', 'exec', 'prisma', 'generate');
  if (!localPrisma(root)) throw Error('Missing or external Prisma client in API checkout');
  run(
    process.execPath,
    [
      '-e',
      "const api = require('node:module').createRequire(require('node:path').resolve('apps/api/package.json')); if (!api('@prisma/client').PrismaClient) throw Error('Invalid Prisma client')",
    ],
    root,
  );
  run(process.execPath, ['--test', focused], root);
  mkdirSync(dirname(stamp), { recursive: true });
  writeFileSync(stamp, JSON.stringify({ dependencies, shared, prisma }));
  return {
    parentWorkspace,
    install,
    build,
    generate,
    python,
    elapsedMs: Math.round(performance.now() - started),
  };
}

if (resolve(process.argv[1] ?? '') === script) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--python'))
    throw Error('Usage: node scripts/agents/prepare-workspace.mjs [--python]');
  const result = prepareWorkspace({
    root: resolve(dirname(script), '../..'),
    python: args.includes('--python'),
  });
  if (result.parentWorkspace)
    console.warn('Parent lockfile detected. Only this checkout was prepared and tested.');
  console.log(JSON.stringify(result));
}
