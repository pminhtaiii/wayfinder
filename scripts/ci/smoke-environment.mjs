import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const PREFIX = '[run-smoke-sanity]';
export const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
export function safeLabel(value, fallback = 'process') {
  const normalized = String(value ?? '')
    .replace(/[\r\n\t\0]/g, ' ')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 64);
  return normalized || fallback;
}

export function joinFromRoot(rootDir, ...segments) {
  return rootDir.startsWith('/')
    ? path.posix.join(rootDir, ...segments)
    : path.join(rootDir, ...segments);
}

function defaultPort(parsedUrl) {
  return parsedUrl.port || (parsedUrl.protocol === 'https:' ? '443' : '80');
}

function stripTrailingSlashes(value) {
  return value.replace(/\/+$/, '');
}

function urlFromEnvironment(env, name, fallback, { required = false } = {}) {
  const value = env[name];
  if (required && !value) {
    throw new Error(`${PREFIX} Error: ${name} is required.`);
  }
  return requireLoopbackUrl(name, value || fallback);
}

export function parseCliArgs(argv) {
  let mode;
  let resetDb = false;

  for (const argument of argv) {
    if (argument.startsWith('--mode=')) {
      if (mode !== undefined) {
        throw new Error(`${PREFIX} Error: Duplicate --mode option.`);
      }
      mode = argument.slice('--mode='.length);
      if (mode !== 'local' && mode !== 'ci') {
        throw new Error(`${PREFIX} Error: --mode must be "local" or "ci".`);
      }
      continue;
    }

    if (argument === '--reset-db') {
      if (resetDb) {
        throw new Error(`${PREFIX} Error: Duplicate --reset-db option.`);
      }
      resetDb = true;
      continue;
    }

    throw new Error(`${PREFIX} Error: Unknown option.`);
  }

  if (mode === undefined) {
    throw new Error(`${PREFIX} Error: Exactly one --mode=local|ci option is required.`);
  }
  if (resetDb && mode !== 'local') {
    throw new Error(`${PREFIX} Error: --reset-db is permitted only in local mode.`);
  }

  return { mode, resetDb };
}

export function requireLoopbackUrl(label, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${PREFIX} Error: ${safeLabel(label, 'URL')} must be a valid HTTP(S) URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${PREFIX} Error: ${safeLabel(label, 'URL')} must be an HTTP(S) URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${PREFIX} Error: ${safeLabel(label, 'URL')} must not contain credentials.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const ipv4Parts = hostname.split('.');
  const isIpv4Loopback =
    ipv4Parts.length === 4 &&
    ipv4Parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
    Number(ipv4Parts[0]) === 127;
  const isIpv6Loopback =
    hostname === '[::1]' || hostname === '::1' || hostname === '[0:0:0:0:0:0:0:1]';

  if (hostname !== 'localhost' && !isIpv4Loopback && !isIpv6Loopback) {
    throw new Error(
      `${PREFIX} Error: ${safeLabel(label, 'URL')} must use an explicit loopback host.`,
    );
  }

  return parsed;
}

export function databaseNameFromUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${PREFIX} Error: DATABASE_URL must be a valid PostgreSQL URL.`);
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`${PREFIX} Error: DATABASE_URL must be a PostgreSQL URL.`);
  }

  const encodedName = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
  try {
    return decodeURIComponent(encodedName);
  } catch {
    throw new Error(`${PREFIX} Error: DATABASE_URL contains an invalid encoded database name.`);
  }
}

export function assertSafeLocalReset(databaseUrl) {
  let name = '';
  try {
    name = databaseNameFromUrl(databaseUrl);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(PREFIX)) throw error;
    throw new Error(`${PREFIX} Error: DATABASE_URL must be a valid PostgreSQL URL.`);
  }

  if (name !== 'smoke_test') {
    const displayName = String(name)
      .replace(/[\r\n\t\0]/g, ' ')
      .slice(0, 128);
    throw new Error(
      `${PREFIX} Error: Refusing to reset database "${displayName}". Local reset is restricted strictly to "smoke_test".`,
    );
  }

  return name;
}

function createRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
}

export function createProcessDefinitions({
  rootDir = REPOSITORY_ROOT,
  env = process.env,
  mode = 'local',
  runId = createRunId(),
} = {}) {
  const mockUrl = urlFromEnvironment(env, 'SMOKE_MOCK_URL', 'http://127.0.0.1:4010', {
    required: mode === 'ci',
  });
  const apiUrl = urlFromEnvironment(env, 'SMOKE_API_URL', 'http://127.0.0.1:3001/api');
  const agentUrl = urlFromEnvironment(env, 'SMOKE_AGENT_URL', 'http://127.0.0.1:3002');
  const webUrl = urlFromEnvironment(env, 'SMOKE_WEB_URL', 'http://127.0.0.1:3000');
  const diagnosticsDir = joinFromRoot(rootDir, '.smoke-diagnostics', runId);
  const common = {
    shell: false,
    detached: true,
  };

  const withLogs = (definition) => ({
    ...common,
    ...definition,
    stdoutPath: joinFromRoot(diagnosticsDir, `${definition.name}.stdout.log`),
    stderrPath: joinFromRoot(diagnosticsDir, `${definition.name}.stderr.log`),
  });

  return [
    withLogs({
      name: 'mock',
      command: process.execPath,
      args: [joinFromRoot(rootDir, 'tests', 'smoke', 'mocks', 'mock-server.mjs')],
      cwd: rootDir,
      env: { ...env, MOCK_PORT: defaultPort(mockUrl) },
    }),
    withLogs({
      name: 'api',
      command: process.execPath,
      args: [joinFromRoot(rootDir, 'apps', 'api', 'dist', 'main.js')],
      cwd: joinFromRoot(rootDir, 'apps', 'api'),
      env: {
        ...env,
        AGENT_SERVICE_URL: stripTrailingSlashes(agentUrl.href),
        DUFFEL_API_URL: stripTrailingSlashes(mockUrl.href),
        STRIPE_API_URL: stripTrailingSlashes(mockUrl.href),
        FEATURE_FLAG_BOOKING_READINESS: env.FEATURE_FLAG_BOOKING_READINESS || 'true',
        FEATURE_FLAG_CHAT_HANDOFF_ACCEPT: env.FEATURE_FLAG_CHAT_HANDOFF_ACCEPT || 'true',
        FEATURE_FLAG_CHAT_HANDOFF_ISSUE: env.FEATURE_FLAG_CHAT_HANDOFF_ISSUE || 'true',
      },
    }),
    withLogs({
      name: 'agent',
      command: 'uv',
      args: [
        'run',
        'uvicorn',
        'agent.main:app',
        '--host',
        '127.0.0.1',
        '--port',
        defaultPort(agentUrl),
        '--app-dir',
        'src',
      ],
      cwd: joinFromRoot(rootDir, 'apps', 'agent'),
      env: { ...env, NESTJS_API_URL: stripTrailingSlashes(apiUrl.href) },
    }),
    withLogs({
      name: 'web',
      command: process.execPath,
      args: [
        joinFromRoot(rootDir, 'apps', 'web', 'node_modules', 'next', 'dist', 'bin', 'next'),
        'start',
        '--hostname',
        '127.0.0.1',
        '--port',
        defaultPort(webUrl),
      ],
      cwd: joinFromRoot(rootDir, 'apps', 'web'),
      env: { ...env, API_URL: stripTrailingSlashes(apiUrl.href) },
    }),
  ];
}

function jsonValidator(predicate) {
  return async (response) => {
    if (response?.status !== 200) return false;
    try {
      return Boolean(predicate(await response.json()));
    } catch {
      return false;
    }
  };
}

export function createReadinessProbes(env) {
  const api = stripTrailingSlashes(
    urlFromEnvironment(env, 'SMOKE_API_URL', 'http://127.0.0.1:3001/api').href,
  );
  const web = stripTrailingSlashes(
    urlFromEnvironment(env, 'SMOKE_WEB_URL', 'http://127.0.0.1:3000').href,
  );
  const agent = stripTrailingSlashes(
    urlFromEnvironment(env, 'SMOKE_AGENT_URL', 'http://127.0.0.1:3002').href,
  );
  const mock = stripTrailingSlashes(
    urlFromEnvironment(env, 'SMOKE_MOCK_URL', 'http://127.0.0.1:4010').href,
  );

  return [
    {
      name: 'api',
      url: `${api}/health`,
      validate: jsonValidator(
        (body) =>
          body?.status === 'ok' &&
          body?.dependencies?.database === 'up' &&
          body?.dependencies?.redis === 'up',
      ),
    },
    {
      name: 'web',
      url: `${web}/`,
      validate: async (response) => {
        if (response?.status !== 200) return false;
        try {
          const html = (await response.text()).toLowerCase();
          return html.includes('wayfinder') || html.includes('landing-title');
        } catch {
          return false;
        }
      },
    },
    {
      name: 'web-upstream',
      url: `${web}/health/upstream`,
      validate: jsonValidator((body) => body?.status === 'ok' && body?.upstream === 'up'),
    },
    {
      name: 'agent',
      url: `${agent}/health`,
      validate: async (response) => response?.status === 200,
    },
    {
      name: 'api-agent',
      url: `${api}/health/agent`,
      validate: jsonValidator((body) => body?.status === 'ok'),
    },
    {
      name: 'mock',
      url: `${mock}/__mock/health`,
      validate: async (response) => response?.status === 200,
    },
  ];
}
