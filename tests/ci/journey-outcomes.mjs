import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expectedJourneys } from '../../scripts/ci/e2e-journeys.mjs';
import { requiredVariants } from '../../scripts/ci/fulfillment-evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const localLanes = ['booking', 'replay'];

// Provider counts are per-case deltas from the simulator baseline. The browser
// assertions own the live observations. No database records leave their runner.
export function journeyMap() {
  const outcomes = JSON.parse(
    readFileSync(new URL('../../scripts/ci/journey-outcomes.json', import.meta.url)),
  );
  for (const { lane, cases, visible, durable, provider } of Object.values(outcomes)) {
    const inventory = lane === 'browser' ? requiredVariants : expectedJourneys(lane);
    if (
      !Array.isArray(cases) ||
      !cases.length ||
      new Set(cases).size !== cases.length ||
      cases.some((name) => !inventory.includes(name)) ||
      !visible?.trim() ||
      !Object.keys(durable).length ||
      !Object.keys(provider).length
    ) {
      throw Error('Incomplete journey or unknown scenario');
    }
  }
  return outcomes;
}

// Exercise the outcome contract with synthetic observations. This is never
// accepted in place of the live suites or their own signed-off case lists.
export function verifyOutcome(journey, observation) {
  const policy = journeyMap();
  if (!Object.hasOwn(policy, journey)) throw Error('Unknown journey');
  const { visible, durable, provider } = policy[journey];
  if (!isDeepStrictEqual(observation, { visible, durable, provider })) {
    throw Error('Contradictory or incomplete journey evidence');
  }
}

// Local reproduction. CI already runs these lanes under e2e-chat-system.
// A01, A03 and A21 require the separate controlled e2e-fulfillment verdict.
export function runJourneys(args, invoke = spawnSync) {
  if (args.length > 1 || (args.length && !localLanes.includes(args[0]))) {
    throw Error('Select booking or replay, or omit the lane to run both');
  }
  const policy = journeyMap();
  return (args.length ? args : localLanes).flatMap((lane) => {
    const result = invoke(process.execPath, ['scripts/ci/e2e-journeys.mjs', lane], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error || result.status !== 0) throw Error(lane + ' failed');
    return Object.keys(policy).filter((key) => policy[key].lane === lane);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const passed = runJourneys(process.argv.slice(2));
  console.log('Local journeys passed — ' + passed.join(', '));
  console.log('Payment, fulfillment and recovery require the separate e2e-fulfillment run.');
}
