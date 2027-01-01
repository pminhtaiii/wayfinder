import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planFulfillment, workerIdentity } from './fulfillment-manifest.mjs';
import { runControlledLane } from './run-fulfillment-acceptance.mjs';

export async function runWorker({ lane, partition, ...policy }, runtime) {
  const manifest = planFulfillment(policy);
  const assignment = manifest.assignments.find(
    (entry) => entry.lane === lane && entry.partition === partition,
  );
  if (!assignment) throw Error('Unassigned fulfillment worker');
  const identity = workerIdentity(manifest, assignment);
  const evidence = await runControlledLane(assignment, identity.run, runtime);
  return { identity, exit: 0, teardown: 'complete', evidence };
}

async function main(args) {
  const [width, lane, partition, file] = args;
  if (args.length !== 4 || !/^[124]$/.test(width) || !/^[0-3]$/.test(partition) || !file) {
    throw Error('Expected width, lane, partition and receipt file');
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  if (process.send) {
    process.once('disconnect', interrupt);
    if (!process.connected) interrupt();
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const receipt = await runWorker(
      {
        sha: process.env.GITHUB_SHA,
        runId: process.env.GITHUB_RUN_ID,
        attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        decision: { conclusion: 'success', relevant: true },
        width: Number(width),
        lane,
        partition: Number(partition),
      },
      { signal: controller.signal },
    );
    controller.signal.throwIfAborted();
    writeFileSync(file, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  } finally {
    process.off('disconnect', interrupt);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(() => {
    console.error('Controlled worker failed or was interrupted');
    process.exitCode = 1;
  });
}
