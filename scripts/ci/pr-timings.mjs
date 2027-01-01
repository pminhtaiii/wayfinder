import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
function check(condition) {
  if (!condition) throw new Error('Incomplete timing data');
}

function timestamp(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value));
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value.slice(0, 19)));
  return ms / 1000;
}

// Job exports contain every attempt. Required job names come from the approved
// policy, independently of what the run happened to execute.
export function measureTrial(trial, requiredNames, mode = 'observed') {
  const origin = Math.min(...trial.workflows.map((run) => timestamp(run.created_at)));
  const missing = new Set(requiredNames);
  check(missing.size > 0 && missing.size === requiredNames.length);
  const ids = new Set();
  let queueSeconds = Infinity;
  let elapsedSeconds = 0;
  let dependencyWaitSeconds = null;
  let runnerSeconds = 0;
  let longestJobSeconds = 0;
  let failures = 0;
  let cancellations = 0;
  let retries = 0;
  for (const run of trial.workflows) {
    check(run.head_sha === trial.sha && run.jobs.length > 0);
    const created = timestamp(run.created_at);
    // Skipped jobs never acquired a runner. Their timestamps may be null or
    // synthetic, and must not delay a downstream job that lists them in needs.
    const completed = new Map(
      run.jobs.map((job) => [
        job.id,
        job.conclusion === 'skipped' ? created : timestamp(job.completed_at),
      ]),
    );
    const start = mode === 'modeled' ? created : origin;
    for (const job of run.jobs) {
      check(Number.isSafeInteger(job.id) && job.id > 0 && !ids.has(job.id));
      ids.add(job.id);
      if (job.conclusion === 'skipped') {
        check(!requiredNames.includes(job.name));
        continue;
      }
      const began = timestamp(job.started_at);
      const ended = completed.get(job.id);
      // Optional dependency IDs come from the workflow graph. Report the longest
      // release delay rather than adding waits that overlap across parallel jobs.
      if (job.needs !== undefined) {
        check(Array.isArray(job.needs));
        const release = Math.max(created, ...job.needs.map((id) => completed.get(id)));
        check(release <= began);
        dependencyWaitSeconds = Math.max(dependencyWaitSeconds ?? 0, release - created);
      }
      check(began >= created && ended >= began);
      check(Number.isInteger(job.run_attempt) && job.run_attempt > 0);
      check(typeof job.conclusion === 'string' && job.conclusion.length > 0);
      if (job.run_attempt > 1) retries++;
      if (job.conclusion === 'cancelled') cancellations++;
      else if (job.conclusion !== 'success') failures++;
      queueSeconds = Math.min(queueSeconds, began - start);
      runnerSeconds += ended - began;
      longestJobSeconds = Math.max(longestJobSeconds, ended - began);
      if (requiredNames.includes(job.name)) {
        missing.delete(job.name);
        elapsedSeconds = Math.max(elapsedSeconds, ended - start);
      }
    }
  }
  check(missing.size === 0);
  return {
    elapsedSeconds,
    queueSeconds,
    dependencyWaitSeconds,
    longestJobSeconds,
    runnerSeconds,
    runnerMinutes: runnerSeconds / 60,
    failures,
    cancellations,
    retries,
  };
}

function summarize(rows) {
  const times = rows.map((row) => row.elapsedSeconds).sort((a, b) => a - b);
  const total = (key) => rows.reduce((sum, row) => sum + row[key], 0);
  return {
    medianSeconds: times[Math.ceil(rows.length / 2) - 1],
    p95Seconds: times[Math.ceil(rows.length * 0.95) - 1],
    meanRunnerMinutes: total('runnerSeconds') / rows.length / 60,
    meanQueueSeconds: total('queueSeconds') / rows.length,
    meanDependencyWaitSeconds: rows.some((row) => row.dependencyWaitSeconds === null)
      ? null
      : total('dependencyWaitSeconds') / rows.length,
    retries: total('retries'),
    failures: total('failures'),
    cancellations: total('cancellations'),
  };
}

function labels(values) {
  check(Array.isArray(values) && values.length && new Set(values).size === values.length);
  check(values.every((value) => typeof value === 'string' && value.trim()));
  return JSON.stringify([...values].sort());
}

function compare({ mode, width, requiredNames, benchmarkNames, pairs, superseded = [] }) {
  check(['observed', 'modeled'].includes(mode) && [2, 4].includes(width));
  check(Array.isArray(pairs) && pairs.length > 0 && Array.isArray(superseded));
  labels(requiredNames);
  // Both name lists are policy inputs, independent of worker-supplied job metadata.
  if (mode === 'modeled') {
    labels(benchmarkNames);
    check(benchmarkNames.every((name) => requiredNames.includes(name)));
  }
  const commits = new Set();
  const supplemental = new Map();
  const ids = new Set();
  let coverageMismatch = false;
  let cleanupFailures = 0;
  const metrics = (row, expectedWidth) => {
    check(row.width === expectedWidth && /^[a-f0-9]{40}$/.test(row.sha));
    check(typeof row.cleanupPassed === 'boolean');
    if (!row.cleanupPassed) cleanupFailures++;
    const result = measureTrial(row, requiredNames, mode);
    check(
      row.workflows.some(
        (run) =>
          run.supplemental !== true && run.jobs.some((job) => requiredNames.includes(job.name)),
      ),
    );
    for (const run of row.workflows) {
      for (const job of run.jobs) {
        // A shared runtime export may be reused for both modeled widths.
        if (mode === 'modeled' && run.supplemental === true) {
          check(!benchmarkNames.includes(job.name));
          const record = JSON.stringify([
            row.sha,
            run.created_at,
            job.name,
            job.started_at,
            job.completed_at,
            job.run_attempt,
            job.conclusion,
          ]);
          if (supplemental.has(job.id)) {
            check(supplemental.get(job.id) === record);
            continue;
          }
          supplemental.set(job.id, record);
        }
        check(!ids.has(job.id));
        ids.add(job.id);
      }
    }
    return result;
  };
  const baseline = [];
  const proposed = [];
  for (const { serial, candidate } of pairs) {
    for (const key of ['sha', 'event', 'runner', 'cache']) {
      check(
        typeof serial[key] === 'string' && serial[key].trim() && serial[key] === candidate[key],
      );
    }
    commits.add(serial.sha);
    if (labels(serial.suites) !== labels(candidate.suites)) coverageMismatch = true;
    baseline.push(metrics(serial, 1));
    proposed.push(metrics(candidate, width));
  }
  const serial = summarize(baseline);
  const candidate = summarize(proposed);
  const retired = {
    count: superseded.length,
    runnerMinutes: 0,
    cancellations: 0,
    failures: 0,
    retries: 0,
  };
  for (const row of superseded) {
    const names = row.workflows.flatMap((run) =>
      run.jobs.filter((job) => job.conclusion !== 'skipped').map((job) => job.name),
    );
    if (!names.length) continue;
    const past = measureTrial(row, [...new Set(names)]);
    for (const key of ['runnerMinutes', 'cancellations', 'failures', 'retries'])
      retired[key] += past[key];
  }
  const faster = candidate.medianSeconds < serial.medianSeconds;
  const withinBudget =
    faster &&
    candidate.medianSeconds <= 360 &&
    candidate.p95Seconds <= 540 &&
    candidate.meanRunnerMinutes <= serial.meanRunnerMinutes;
  const enough = pairs.length >= 20 && commits.size >= 3;
  const unsafe =
    coverageMismatch ||
    cleanupFailures ||
    [serial, candidate].some((row) => row.retries || row.failures || row.cancellations);
  const decision = unsafe ? 'hold' : !enough ? 'insufficient-data' : withinBudget ? 'pass' : 'hold';
  return {
    decision,
    mode,
    width,
    commits: commits.size,
    pairs: pairs.length,
    serial,
    candidate,
    coverageMismatch,
    cleanupFailures,
    superseded: retired,
  };
}

// Compare one width and mode per export. See tests/ci/037-timings.test.mjs for
// the paired JSON shape. Read from stdin so the reporter needs no GitHub access.
export function compareTimings(input) {
  try {
    return compare(input);
  } catch {
    return { decision: 'insufficient-data' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    // Avoid echoing untrusted JSON fragments or source paths.
    input = null;
  }
  process.stdout.write(JSON.stringify(compareTimings(input)) + '\n');
}
