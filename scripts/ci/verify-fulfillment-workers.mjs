import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { planFulfillment, verifyFulfillment, workerIdentity } from './fulfillment-manifest.mjs';
import { runWorker } from './fulfillment-worker.mjs';

function launch({ lane, partition }, file, policy, signal) {
  const args = ['scripts/ci/fulfillment-worker.mjs', '2', lane, String(partition), file];
  return new Promise((finish, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, GITHUB_SHA: policy.sha },
    });
    child.once('error', reject);
    // Closing the dedicated IPC channel asks the CLI to unwind its own
    // process tree and containers, including when the parent disappears.
    const cancel = () => {
      if (child.connected) child.disconnect();
    };
    signal.addEventListener('abort', cancel, { once: true });
    child.once('close', (status) => {
      signal.removeEventListener('abort', cancel);
      finish(status);
    });
  });
}

// The comparison runs on a disposable Linux runner. Observe containers only.
// The respective worker owns cleanup and verifies its random execution label.
function containers(filter) {
  return execFileSync('docker', ['ps', '-aq', '--no-trunc', '--filter', filter], {
    timeout: 15000,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean);
}

async function waitFor(predicate, signal) {
  const until = Date.now() + 180000;
  while (!predicate()) {
    if (Date.now() >= until) throw Error('Worker startup deadline exceeded');
    await delay(500, undefined, { signal });
  }
}

async function probe(startPeer, policy, signal) {
  const redis = 'label=com.booking.fulfillment-harness.worker';
  const postgres = 'ancestor=postgres:16-alpine';
  const before = new Set([...containers(redis), ...containers(postgres)]);
  const fresh = (filter) => containers(filter).filter((id) => !before.has(id));
  const abort = new AbortController();
  const interrupted = runWorker(
    { ...policy, lane: 'browser', partition: 0 },
    { signal: AbortSignal.any([signal, abort.signal]) },
  ).then(
    () => false,
    (error) => error === abort.signal.reason,
  );
  let peer;
  try {
    await waitFor(() => fresh(redis).length === 1, signal);
    peer = Promise.allSettled([startPeer()]);
    // Observe the second database before signalling the browser probe.
    await waitFor(() => fresh(postgres).length === 2, signal);
  } finally {
    abort.abort();
    await Promise.allSettled([interrupted, peer]);
    signal.throwIfAborted();
  }
  if (!(await interrupted) || fresh(redis).length || fresh(postgres).length) {
    throw Error('Interruption did not cleanly cancel the isolated worker');
  }
  if ((await peer)[0].status !== 'fulfilled') throw Error('Timeout peer failed');
}

export async function compareWorkers(
  { sha, runId, attempt },
  runtime = { launch, probe },
  signal = new AbortController().signal,
) {
  const policy = {
    sha,
    runId,
    attempt,
    width: 2,
    decision: { conclusion: 'success', relevant: true },
  };
  const manifest = planFulfillment(policy);
  const directory = mkdtempSync(join(tmpdir(), 'fulfillment-comparison-'));
  const jobs = [];
  const receipts = [];
  async function execute(assignment) {
    signal.throwIfAborted();
    const identity = workerIdentity(manifest, assignment);
    const file = join(directory, identity.lane + identity.partition + '.json');
    const exit = await runtime.launch(assignment, file, policy, signal);
    signal.throwIfAborted();
    jobs.push({ identity, conclusion: exit === 0 ? 'success' : 'failure' });
    receipts.push(JSON.parse(readFileSync(file, 'utf8')));
  }
  try {
    for (const lanes of [['browser'], ['lifecycle', 'reconciliation']]) {
      const group = manifest.assignments.filter(({ lane }) => lanes.includes(lane));
      const results = await Promise.allSettled(group.map(execute));
      signal.throwIfAborted();
      if (results.some((result) => result.status === 'rejected')) throw Error('Worker failed');
    }
    const timeout = manifest.assignments.find(({ lane }) => lane === 'timeout');
    await runtime.probe(() => execute(timeout), policy, signal);
    signal.throwIfAborted();
    return verifyFulfillment(policy, { manifest, jobs, receipts });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function runComparison(revision, runtime, events = process) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  events.on('SIGINT', cancel);
  events.on('SIGTERM', cancel);
  try {
    return await compareWorkers(revision, runtime, controller.signal);
  } finally {
    events.off('SIGINT', cancel);
    events.off('SIGTERM', cancel);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (sha !== process.env.PR_HEAD_SHA) throw Error('Unexpected verification checkout');
  try {
    const cases = await runComparison({
      sha,
      runId: process.env.GITHUB_RUN_ID,
      attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    });
    console.log(
      'Verified interrupted worker cleanup, three API lanes and ' + cases + ' browser cases.',
    );
  } catch {
    console.error('Incomplete fulfillment worker verification');
    process.exitCode = 1;
  }
}
