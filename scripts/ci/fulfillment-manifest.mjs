import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requiredVariants, verifyEvidence } from './fulfillment-evidence.mjs';

// Preserve the controlled reporter selections independently of collected results.
const inventory = {
  lifecycle: requiredVariants.filter((id) => /^A(0[1-9]|21)\./.test(id)),
  reconciliation: requiredVariants.filter((id) => /^A1[0-5]\./.test(id)),
  timeout: ['A20'],
  browser: requiredVariants,
};

function requireValid(condition) {
  if (!condition) throw Error('Invalid fulfillment manifest or evidence');
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function browserPartitions(width, durations = {}, together = []) {
  const remaining = new Set(requiredVariants);
  const tasks = [];
  function addTask(variants) {
    requireValid(Array.isArray(variants) && variants.length > 0);
    let weight = 0;
    for (const id of variants) {
      requireValid(remaining.delete(id));
      const duration = Object.hasOwn(durations, id) ? durations[id] : 1;
      requireValid(Number.isSafeInteger(duration) && duration > 0);
      weight += duration;
    }
    tasks.push({ variants: [...variants], weight });
  }
  for (const group of together) addTask(group);
  for (const id of remaining) addTask([id]);
  requireValid(tasks.length >= width);
  tasks.sort((a, b) => b.weight - a.weight || (a.variants[0] < b.variants[0] ? -1 : 1));

  const bins = Array.from({ length: width }, () => ({ variants: [], weight: 0 }));
  for (const task of tasks) {
    const bin = bins.reduce((a, b) => (a.weight <= b.weight ? a : b));
    bin.weight += task.weight;
    bin.variants.push(...task.variants);
  }
  return bins.map(({ variants }, partition) => ({ lane: 'browser', partition, variants }));
}

// Options come from trusted policy and scheduler inputs, never a worker artifact.
export function planFulfillment({ sha, runId, attempt, decision, width, durations, together }) {
  requireValid(
    typeof sha === 'string' &&
      /^[a-f0-9]{40}$/.test(sha) &&
      typeof runId === 'string' &&
      /^[1-9]\d*$/.test(runId) &&
      Number.isSafeInteger(attempt) &&
      attempt > 0 &&
      decision?.conclusion === 'success' &&
      typeof decision.relevant === 'boolean' &&
      [1, 2, 4].includes(width),
  );
  const assignments = [];
  if (decision.relevant) {
    for (const lane of ['lifecycle', 'reconciliation', 'timeout']) {
      assignments.push({ lane, partition: 0, variants: [...inventory[lane]] });
    }
    assignments.push(...browserPartitions(width, durations, together));
  }
  return { version: 1, sha, runId, attempt, inventoryDigest: digest(inventory), assignments };
}

// Pass run through FULFILLMENT_ACCEPTANCE_RUN to the existing reporter. Bind
// the selection too, so changing width cannot reuse a different worker's file.
export function workerIdentity(manifest, assignment) {
  const { version, sha, runId, attempt, inventoryDigest } = manifest;
  const context = { version, sha, runId, attempt, inventoryDigest };
  const { lane, partition } = assignment;
  return { ...context, lane, partition, run: digest([manifest, lane, partition]) };
}

function take(records, identity) {
  const index = records.findIndex((record) => isDeepStrictEqual(record?.identity, identity));
  requireValid(index >= 0);
  return records.splice(index, 1)[0];
}

function verifyLane(assignment, run, evidence, browser) {
  const { lane, variants } = assignment;
  if (lane !== 'browser') {
    const cases = variants.map((variant) => ({ variant, status: 'passed', retry: 0 }));
    requireValid(isDeepStrictEqual(evidence, { run, cleanup: 'complete', cases }));
    return;
  }
  requireValid(Array.isArray(evidence?.cases));
  const { cases } = evidence;
  requireValid(isDeepStrictEqual(evidence, { run, cleanup: 'complete', cases }));
  const missing = new Set(variants);
  for (const entry of cases) requireValid(missing.delete(entry?.variant));
  requireValid(missing.size === 0);
  browser.push(...cases);
}

function verify(options, { manifest, jobs, receipts }, serialRun) {
  const expected = planFulfillment(options);
  requireValid(isDeepStrictEqual(manifest, expected));
  const { assignments } = expected;
  for (const records of [jobs, receipts]) {
    requireValid(Array.isArray(records) && records.length === assignments.length);
  }
  const pending = jobs.slice();
  const results = receipts.slice();
  const browser = [];
  for (const assignment of assignments) {
    const identity = workerIdentity(expected, assignment);
    requireValid(isDeepStrictEqual(take(pending, identity), { identity, conclusion: 'success' }));
    const receipt = take(results, identity);
    const { evidence } = receipt;
    requireValid(isDeepStrictEqual(receipt, { identity, exit: 0, teardown: 'complete', evidence }));
    verifyLane(assignment, serialRun ?? identity.run, evidence, browser);
  }
  if (!assignments.length) return 0;
  const run = digest(expected);
  return verifyEvidence(run, { run, cleanup: 'complete', cases: browser }, 0);
}

export function verifyFulfillment(options, input) {
  return verify(options, input);
}

// The serial runner issues one nonce for all four reporter files. Take it from
// the trusted launcher for this attempt, independently of any reported run.
export function verifySerial(options, input, run) {
  requireValid(options.width === 1 && typeof run === 'string' && run.length > 0);
  return verify(options, input, run);
}
