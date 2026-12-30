// Loaded by the isolated Nest child only. No application route, ledger access
// or wall-clock changes to JWT verification, PostgreSQL leases or providers.
if (process.env.NODE_ENV !== 'test' || !process.env.FULFILLMENT_HARNESS_RUN_ID || !process.send)
  throw Error('Controlled API requires an owned child process');

// Load the same clock instance as the API. The source-only clock test has
// no API entry point, even when a previous build is present on disk.
const path = require('node:path');
const { recoveryClock } =
  process.argv[1] === path.resolve(__dirname, '../../dist/main.js')
    ? require('../../dist/payment-fulfillment/recovery-clock.js')
    : require('../../src/payment-fulfillment/recovery-clock');
let offset = 0;
let worker;
let registry;
let draining = false;
process.once('fulfillment:ready', (service, timers) => {
  worker = service;
  registry = timers;
});

async function drain({ requestId, milliseconds, maxJobs, runId }) {
  const fail = () => process.send({ requestId, failed: true });
  if (
    !worker ||
    draining ||
    runId !== process.env.FULFILLMENT_HARNESS_RUN_ID ||
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 0 ||
    milliseconds > 86400000 ||
    !Number.isSafeInteger(maxJobs) ||
    maxJobs < 0 ||
    maxJobs > 1000
  )
    return fail();
  draining = true;
  try {
    // Take over automatic ticks only when this run opts into explicit stepping.
    if (registry) {
      registry.deleteInterval('fulfillment-reconciliation');
      registry = undefined;
    }
    offset += milliseconds;
    recoveryClock.now = () => new Date(Date.now() + offset);
    const executedJobIds = [];
    while (true) {
      const job = await worker.nextRecoveryJob();
      const nextDueAt = job ? (job.nextReconcileAt ?? recoveryClock.now()) : null;
      const due = nextDueAt !== null && nextDueAt <= recoveryClock.now();
      if (!due || executedJobIds.length >= maxJobs) {
        process.send({ requestId, executedJobIds, nextDueAt, exceededBudget: due });
        return;
      }
      const result = await worker.inspect(job.id);
      if (result.outcome === 'busy' || result.outcome === 'inactive') return fail();
      executedJobIds.push(job.id);
    }
  } catch {
    fail();
  } finally {
    draining = false;
  }
}

process.on('message', (command) => {
  if (command?.type === 'drain') return void drain(command);
  if (Number.isSafeInteger(command) && command > 0 && command <= 86400000) {
    offset += command;
    recoveryClock.now = () => new Date(Date.now() + offset);
  } else if (command === 'disable') {
    process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = 'false';
  } else if (command === 'short-lease') {
    process.env.FULFILLMENT_RECOVERY_LEASE_MS = '10000';
  } else if (command === 'restart-lease') {
    process.env.FULFILLMENT_RECOVERY_LEASE_MS = '60000';
  } else {
    return process.send('invalid');
  }
  process.send('applied');
});
