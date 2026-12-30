import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitForReady as defaultWaitForReady } from '../../tests/smoke/helpers/wait-for-ready.mjs';
import {
  monitorServiceExits,
  createTransientDiagnostics,
  spawnDefinition,
  removeOwnedEntry,
  startTransientChild,
  terminateOwnedChildren,
  installShutdownHandlers,
} from './smoke-processes.mjs';
import {
  PREFIX,
  REPOSITORY_ROOT,
  safeLabel,
  joinFromRoot,
  parseCliArgs,
  assertSafeLocalReset,
  createProcessDefinitions,
  createReadinessProbes,
} from './smoke-environment.mjs';
export { terminateOwnedChildren, installShutdownHandlers } from './smoke-processes.mjs';
export {
  parseCliArgs,
  requireLoopbackUrl,
  databaseNameFromUrl,
  assertSafeLocalReset,
  createProcessDefinitions,
} from './smoke-environment.mjs';

const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 120000;
const MODULE_PATH = fileURLToPath(import.meta.url);
function createCancelableReadinessClock() {
  let cancelled = false;
  const handles = new Map();
  const schedule = (settle, milliseconds) => {
    if (cancelled) {
      queueMicrotask(settle);
      return null;
    }
    const handle = setTimeout(() => {
      handles.delete(handle);
      settle();
    }, milliseconds);
    handles.set(handle, settle);
    return handle;
  };

  return {
    clock: {
      now: () => (cancelled ? Number.POSITIVE_INFINITY : Date.now()),
      sleep: (milliseconds) => new Promise((resolve) => schedule(resolve, milliseconds)),
      setTimeout: (callback, milliseconds) => schedule(callback, milliseconds),
      clearTimeout: (handle) => {
        if (handle === null || !handles.has(handle)) return;
        clearTimeout(handle);
        handles.delete(handle);
      },
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      const pending = [...handles.entries()];
      handles.clear();
      for (const [handle, settle] of pending) {
        clearTimeout(handle);
        settle();
      }
    },
  };
}

function assertRunOptions(mode, resetDb) {
  if (mode !== 'local' && mode !== 'ci') {
    throw new Error(`${PREFIX} Error: mode must be "local" or "ci".`);
  }
  if (resetDb && mode !== 'local') {
    throw new Error(`${PREFIX} Error: database reset is permitted only in local mode.`);
  }
}

function sanitizeCleanupOutcome(outcome) {
  const sanitizeEntries = (entries) =>
    Array.isArray(entries)
      ? entries.map((entry) => ({
          name: safeLabel(entry?.name),
          pid: Number.isInteger(entry?.pid) ? entry.pid : null,
        }))
      : [];
  return {
    graceful: sanitizeEntries(outcome?.graceful),
    forced: sanitizeEntries(outcome?.forced),
  };
}

function sanitizeRunFailure(failure) {
  if (!failure || typeof failure !== 'object' || failure.code !== 'READINESS_TIMEOUT') {
    return failure;
  }
  return {
    code: 'READINESS_TIMEOUT',
    elapsedMs: Number.isFinite(failure.elapsedMs) ? failure.elapsedMs : DEFAULT_TIMEOUT_MS,
    services: Array.isArray(failure.services)
      ? failure.services.map((service) => ({
          service: safeLabel(service?.service, 'service'),
          attempts: Number.isInteger(service?.attempts) ? service.attempts : 0,
          lastStatus: Number.isInteger(service?.lastStatus) ? service.lastStatus : null,
          lastError: service?.lastError ? safeLabel(service.lastError, 'request_failed') : null,
          elapsedMs: Number.isFinite(service?.elapsedMs) ? service.elapsedMs : 0,
        }))
      : [],
  };
}

export async function runSmokeSanity({
  mode,
  resetDb = false,
  rootDir = REPOSITORY_ROOT,
  env = process.env,
  definitions,
  spawn: spawnImpl = nodeSpawn,
  waitForReady = defaultWaitForReady,
  terminateOwnedChildren: terminate = terminateOwnedChildren,
  ownedChildren = [],
  probes,
  diagnostics,
} = {}) {
  let exitMonitor;
  let cancelReadiness;
  let runFailure;

  try {
    assertRunOptions(mode, resetDb);
    const serviceDefinitions = definitions ?? createProcessDefinitions({ rootDir, env, mode });
    const transientDiagnostics =
      diagnostics ??
      (spawnImpl === nodeSpawn ? createTransientDiagnostics(serviceDefinitions) : undefined);
    if (resetDb) {
      assertSafeLocalReset(env.DATABASE_URL);
      const reset = startTransientChild({
        name: 'database-reset',
        command: process.execPath,
        args: [
          joinFromRoot(rootDir, 'node_modules', 'prisma', 'build', 'index.js'),
          'migrate',
          'reset',
          '--force',
        ],
        cwd: rootDir,
        env,
        spawnImpl,
        ownedChildren,
        diagnostics: transientDiagnostics,
      });
      let resetResult;
      try {
        resetResult = await reset.completion;
      } finally {
        removeOwnedEntry(ownedChildren, reset.entry);
      }
      if (resetResult.code !== 0) {
        throw new Error(`${PREFIX} Error: database reset exited with code ${resetResult.code}.`);
      }
    }

    const manageDiagnostics = spawnImpl === nodeSpawn;
    for (const definition of serviceDefinitions) {
      const child = spawnDefinition(spawnImpl, definition, manageDiagnostics);
      ownedChildren.push({
        name: definition.name,
        pid: child.pid,
        child,
        stdoutPath: definition.stdoutPath,
        stderrPath: definition.stderrPath,
      });
    }

    exitMonitor = monitorServiceExits(ownedChildren);
    // The service monitor also notifies active suite waits directly. This handler
    // prevents a later service exit from becoming an unhandled rejection.
    void exitMonitor.failure.catch(() => {});
    exitMonitor.throwIfFailed();
    const readinessController = createCancelableReadinessClock();
    const readiness = Promise.resolve(
      waitForReady({
        probes: probes ?? createReadinessProbes(env),
        intervalMs: DEFAULT_INTERVAL_MS,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        clock: readinessController.clock,
      }),
    );
    cancelReadiness = () => {
      readiness.cancel?.();
      readinessController.cancel();
    };
    let readinessSettled = false;
    let readinessFailure;
    readiness.then(
      () => {
        readinessSettled = true;
      },
      (error) => {
        readinessSettled = true;
        readinessFailure = error;
      },
    );

    // If an injected readiness adapter is already settled, keep direct-await
    // scheduling. Otherwise, race the real probe wait against service exit.
    await Promise.resolve();
    if (readinessSettled) {
      if (readinessFailure !== undefined) throw readinessFailure;
    } else {
      await Promise.race([readiness, exitMonitor.failure]);
    }

    const smoke = startTransientChild({
      name: 'smoke',
      command: process.execPath,
      args: [
        '--test',
        '--test-reporter=spec',
        joinFromRoot(rootDir, 'tests', 'smoke', 'smoke.test.mjs'),
      ],
      cwd: rootDir,
      env,
      spawnImpl,
      ownedChildren,
      serviceMonitor: exitMonitor,
      diagnostics: transientDiagnostics,
    });
    let smokeResult;
    let smokeCompleted = false;
    try {
      smokeResult = await smoke.completion;
      smokeCompleted = true;
    } finally {
      if (smokeCompleted) removeOwnedEntry(ownedChildren, smoke.entry);
    }
    if (smokeResult.code !== 0) {
      throw new Error(`${PREFIX} Error: smoke suite exited with code ${smokeResult.code}.`);
    }

    const sanity = startTransientChild({
      name: 'sanity',
      command: process.execPath,
      args: [
        '--test',
        '--test-reporter=spec',
        joinFromRoot(rootDir, 'tests', 'smoke', 'sanity.test.mjs'),
      ],
      cwd: rootDir,
      env,
      spawnImpl,
      ownedChildren,
      serviceMonitor: exitMonitor,
      diagnostics: transientDiagnostics,
    });
    let sanityResult;
    let sanityCompleted = false;
    try {
      sanityResult = await sanity.completion;
      sanityCompleted = true;
    } finally {
      if (sanityCompleted) removeOwnedEntry(ownedChildren, sanity.entry);
    }
    if (sanityResult.code !== 0) {
      throw new Error(`${PREFIX} Error: sanity suite exited with code ${sanityResult.code}.`);
    }

    return { smokeExitCode: smokeResult.code, sanityExitCode: sanityResult.code };
  } catch (error) {
    runFailure = sanitizeRunFailure(error);
    throw runFailure;
  } finally {
    cancelReadiness?.();
    exitMonitor?.dispose();
    const cleanupOutcome = sanitizeCleanupOutcome(await terminate(ownedChildren));
    if (runFailure && typeof runFailure === 'object') runFailure.cleanup = cleanupOutcome;
  }
}

function safeCliMessage(error) {
  if (error instanceof Error && error.message.startsWith(PREFIX)) return error.message;
  if (error?.code === 'READINESS_TIMEOUT') {
    return `${PREFIX} Error: ${JSON.stringify(error)}`;
  }
  return `${PREFIX} Error: Smoke/sanity orchestration failed; inspect the diagnostics directory.`;
}

async function runCli() {
  const cli = parseCliArgs(process.argv.slice(2));
  const ownedChildren = [];
  const definitions = createProcessDefinitions({
    rootDir: REPOSITORY_ROOT,
    env: process.env,
    mode: cli.mode,
  });
  const diagnosticsDir = path.dirname(definitions[0].stdoutPath);
  const disposeHandlers = installShutdownHandlers({
    processRef: process,
    cleanup: () => terminateOwnedChildren(ownedChildren),
  });

  try {
    console.error(`${PREFIX} Diagnostics: ${diagnosticsDir}`);
    await runSmokeSanity({
      ...cli,
      rootDir: REPOSITORY_ROOT,
      env: process.env,
      definitions,
      ownedChildren,
    });
  } finally {
    disposeHandlers();
  }
}

const isDirectExecution =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(MODULE_PATH).href;

if (isDirectExecution) {
  runCli().catch((error) => {
    console.error(safeCliMessage(error));
    process.exitCode = 1;
  });
}
