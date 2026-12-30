import { execFile } from 'node:child_process';
import { closeSync, createWriteStream, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { PREFIX, safeLabel } from './smoke-environment.mjs';

const DEFAULT_GRACE_PERIOD_MS = 5000;
const terminationRuns = new WeakMap();

const systemClock = {
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

function childExitDescription(name, code, signal, stderrPath) {
  const safeName = safeLabel(name, 'child');
  let description;
  if (Number.isInteger(code)) description = `${safeName} exited with code ${code}`;
  else if (signal) description = `${safeName} exited from signal ${safeLabel(signal, 'unknown')}`;
  else description = `${safeName} exited unexpectedly`;
  return stderrPath ? `${description}; diagnostics: ${stderrPath}` : description;
}

export function monitorServiceExits(ownedChildren) {
  let active = true;
  let rejectExit;
  let observedFailure;
  const listeners = [];
  const subscribers = new Set();
  const failure = new Promise((_, reject) => {
    rejectExit = reject;
  });

  const fail = (error) => {
    if (!active || observedFailure) return;
    observedFailure = error;
    rejectExit(error);
    for (const subscriber of subscribers) subscriber(error);
    subscribers.clear();
  };

  for (const entry of ownedChildren) {
    const onExit = (code, signal) => {
      fail(
        new Error(
          `${PREFIX} Error: ${childExitDescription(entry.name, code, signal, entry.stderrPath)}.`,
        ),
      );
    };
    const onError = () => {
      fail(
        new Error(
          `${PREFIX} Error: ${safeLabel(entry.name)} failed to start${entry.stderrPath ? `; diagnostics: ${entry.stderrPath}` : ''}.`,
        ),
      );
    };
    entry.child.once('exit', onExit);
    entry.child.once('error', onError);
    listeners.push([entry.child, onExit, onError]);
    if (entry.child.exitCode !== null && entry.child.exitCode !== undefined) {
      onExit(entry.child.exitCode, entry.child.signalCode ?? null);
    } else if (entry.child.signalCode !== null && entry.child.signalCode !== undefined) {
      onExit(null, entry.child.signalCode);
    }
  }

  return {
    failure,
    throwIfFailed() {
      if (observedFailure) throw observedFailure;
    },
    subscribe(subscriber) {
      if (observedFailure) {
        subscriber(observedFailure);
        return () => {};
      }
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    dispose() {
      active = false;
      subscribers.clear();
      for (const [child, onExit, onError] of listeners) {
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
      }
    },
  };
}

function waitForChild(child, name, serviceMonitor) {
  if (child.exitCode !== null && child.exitCode !== undefined) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode ?? null });
  }

  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const onExit = (code, signal) => {
      child.removeListener('error', onError);
      unsubscribe();
      resolve({ code, signal });
    };
    const onError = () => {
      child.removeListener('exit', onExit);
      unsubscribe();
      reject(new Error(`${PREFIX} Error: ${safeLabel(name)} failed to start.`));
    };
    const onServiceFailure = (error) => {
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      reject(error);
    };
    child.once('exit', onExit);
    child.once('error', onError);
    if (serviceMonitor) unsubscribe = serviceMonitor.subscribe(onServiceFailure);
  });
}

function openDiagnosticFiles(definition) {
  mkdirSync(path.dirname(definition.stdoutPath), { recursive: true });
  const stdout = openSync(definition.stdoutPath, 'a');
  try {
    const stderr = openSync(definition.stderrPath, 'a');
    return { stdout, stderr };
  } catch (error) {
    closeSync(stdout);
    throw error;
  }
}

export function createTransientDiagnostics(serviceDefinitions) {
  const diagnosticsDir = path.dirname(serviceDefinitions[0].stdoutPath);
  return {
    createTransientLogStreams(name) {
      const safeName = safeLabel(name);
      const stdoutPath = path.join(diagnosticsDir, `${safeName}.stdout.log`);
      const stderrPath = path.join(diagnosticsDir, `${safeName}.stderr.log`);
      mkdirSync(diagnosticsDir, { recursive: true });
      const stdoutLog = createWriteStream(stdoutPath, { flags: 'a' });
      const stderrLog = createWriteStream(stderrPath, { flags: 'a' });
      return {
        stdoutPath,
        stderrPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        attach(child) {
          child.stdout?.pipe(stdoutLog);
          child.stdout?.pipe(process.stdout, { end: false });
          child.stderr?.pipe(stderrLog);
          child.stderr?.pipe(process.stderr, { end: false });
        },
        dispose() {
          stdoutLog.destroy();
          stderrLog.destroy();
        },
      };
    },
  };
}

export function spawnDefinition(spawnImpl, definition, manageDiagnostics) {
  let logFiles;
  try {
    if (manageDiagnostics) logFiles = openDiagnosticFiles(definition);
    return spawnImpl(definition.command, definition.args, {
      cwd: definition.cwd,
      env: definition.env,
      shell: false,
      detached: definition.detached,
      stdio: logFiles ? ['ignore', logFiles.stdout, logFiles.stderr] : 'ignore',
    });
  } finally {
    if (logFiles) {
      closeSync(logFiles.stdout);
      closeSync(logFiles.stderr);
    }
  }
}

export function removeOwnedEntry(ownedChildren, entry) {
  const index = ownedChildren.indexOf(entry);
  if (index !== -1) ownedChildren.splice(index, 1);
}

export function startTransientChild({
  name,
  command,
  args,
  cwd,
  env,
  spawnImpl,
  ownedChildren,
  serviceMonitor,
  diagnostics,
}) {
  const logStreams = diagnostics?.createTransientLogStreams(name);
  let child;
  try {
    child = spawnImpl(command, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: logStreams?.stdio ?? 'inherit',
    });
  } catch (error) {
    logStreams?.dispose?.();
    throw error;
  }
  logStreams?.attach?.(child);
  const entry = {
    name,
    pid: child.pid,
    child,
    stdoutPath: logStreams?.stdoutPath,
    stderrPath: logStreams?.stderrPath,
  };
  ownedChildren.push(entry);
  return { entry, completion: waitForChild(child, name, serviceMonitor) };
}

function defaultIsChildAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function defaultTerminateProcessGroup(processGroupId, signal) {
  try {
    process.kill(processGroupId, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

function defaultIsProcessGroupAlive(entry) {
  try {
    process.kill(-entry.pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
}

function defaultRequestGracefulTermination(child) {
  child.kill('SIGTERM');
}

function defaultTaskkillPidTree(pid) {
  return new Promise((resolve, reject) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (error) =>
      error ? reject(new Error(`${PREFIX} Error: Windows process cleanup failed.`)) : resolve(),
    );
  });
}

export function terminateOwnedChildren(
  ownedChildren,
  {
    platform = process.platform,
    gracePeriodMs = DEFAULT_GRACE_PERIOD_MS,
    clock = systemClock,
    isChildAlive = defaultIsChildAlive,
    isRecordedTreeAlive,
    terminateProcessGroup = defaultTerminateProcessGroup,
    requestGracefulTermination = defaultRequestGracefulTermination,
    taskkillPidTree = defaultTaskkillPidTree,
  } = {},
) {
  if (!Array.isArray(ownedChildren)) {
    return Promise.reject(new TypeError('ownedChildren must be an array'));
  }
  if (terminationRuns.has(ownedChildren)) return terminationRuns.get(ownedChildren);

  const cleanup = (async () => {
    const graceful = [];
    const forced = [];
    const recordedTreeIsAlive =
      isRecordedTreeAlive ??
      (platform !== 'win32' && isChildAlive === defaultIsChildAlive
        ? defaultIsProcessGroupAlive
        : (entry) => isChildAlive(entry.child));
    const liveEntries = ownedChildren.filter(
      (entry) => Number.isInteger(entry.pid) && entry.pid > 0 && recordedTreeIsAlive(entry),
    );

    for (const entry of liveEntries) {
      if (platform === 'win32') {
        await requestGracefulTermination(entry.child);
      } else {
        await terminateProcessGroup(-entry.pid, 'SIGTERM');
      }
      graceful.push({ name: entry.name, pid: entry.pid });
    }

    if (liveEntries.length > 0) await clock.sleep(gracePeriodMs);

    for (const entry of liveEntries) {
      if (!recordedTreeIsAlive(entry)) continue;
      if (platform === 'win32') {
        await taskkillPidTree(entry.pid);
      } else {
        await terminateProcessGroup(-entry.pid, 'SIGKILL');
      }
      forced.push({ name: entry.name, pid: entry.pid });
    }

    return { graceful, forced };
  })();

  terminationRuns.set(ownedChildren, cleanup);
  return cleanup;
}

export function installShutdownHandlers({ processRef = process, cleanup }) {
  if (typeof cleanup !== 'function') throw new TypeError('cleanup must be a function');

  let shutdownPromise;
  const shutdown = (reason) => {
    if (!shutdownPromise) {
      shutdownPromise = Promise.resolve()
        .then(() => cleanup(reason))
        .then(() => {
          processRef.exitCode = 1;
        })
        .catch(() => {
          processRef.exitCode = 1;
        });
    }
    return shutdownPromise;
  };

  const handlers = new Map(
    ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'].map((eventName) => [
      eventName,
      () => void shutdown(eventName),
    ]),
  );
  for (const [eventName, handler] of handlers) processRef.on(eventName, handler);

  const dispose = () => {
    for (const [eventName, handler] of handlers) processRef.removeListener(eventName, handler);
  };
  dispose.shutdown = shutdown;
  dispose.whenSettled = () => shutdownPromise ?? Promise.resolve();
  return dispose;
}
