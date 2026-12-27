// Prepare local ticket handoffs only. An artifact never grants a reservation or acceptance.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve, dirname, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, git, inside, readJson, repository, withLock } from './agent-store.mjs';
import { campaignEntry, object } from './campaign-shared.mjs';
import { validateTicketLedger } from './planning-ticket-ledger.mjs';
import { validateOwnedPaths } from './owned-handoff.mjs';
import { checkCheckoutOwnership } from './active-task-ownership.mjs';

const save = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2) + '\n', { exclusive: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const key = path => process.platform === 'win32' ? path.toLowerCase() : path;

function safePath(root, path, file = false) {
  if (!inside(root, path)) throw new Error('outside-workspace');
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) continue;
    if (info.isSymbolicLink() || (current === path && file ? !info.isFile() : !info.isDirectory())) throw new Error('unsafe-path');
  }
  return path;
}

async function paths(config, name) {
  if (!object(config) || !['checkout', 'runsRoot', 'retainedRoot', 'baseProfile', 'rulesFile'].every(k => isAbsolute(config[k]))) throw new Error('invalid-config');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name)) throw new Error('invalid-run-name');
  const repo = await repository(config.checkout);
  const store = safePath(repo.primary, join(repo.primary, '.agent-work'));
  const runs = safePath(store, resolve(config.runsRoot));
  const retained = safePath(store, resolve(config.retainedRoot));
  if (key(runs) === key(retained) || inside(runs, retained) || inside(retained, runs)) throw new Error('overlapping-stores');
  const root = safePath(runs, join(runs, name));
  return { runs, root, evidence: safePath(root, join(root, 'evidence')), retained: safePath(retained, join(retained, name)) };
}

async function snapshot(config, commit) {
  const repo = await repository(config.checkout);
  const head = git(repo.root, ['rev-parse', 'HEAD']).stdout.trim();
  if (head !== commit) throw new Error('commit-mismatch');
  if (git(repo.root, ['status', '--porcelain']).stdout.trim()) throw new Error('checkout-dirty');
  const profile = await readJson(config.baseProfile);
  const rules = await readJson(config.rulesFile);
  if (!Array.isArray(rules) || rules.length) throw new Error('unexpected-approval-rules');
  if (!Array.isArray(profile.assignments) || !profile.assignments.length || profile.assignments.length > 32) throw new Error('invalid-assignments');
  const [featureDir] = validateOwnedPaths([profile.featureDir]);
  const ledger = await validateTicketLedger(safePath(repo.root, join(repo.root, featureDir)));
  if (ledger.status !== 'passed') throw new Error('invalid-ledger');
  const state = join(repo.primary, '.agent-work', 'state', 'active-tasks.json');
  const active = existsSync(state) ? await readJson(state) : [];
  const owners = new Set();
  const tickets = new Set();
  const inputs = new Set([featureDir + '/spec.md', ...ledger.tickets.map(t => featureDir + '/' + t.file)]);
  const decisions = featureDir + '/contracts/decisions.md';
  if (existsSync(join(repo.root, decisions))) inputs.add(decisions);
  const assignments = [];
  for (const task of profile.assignments) {
    const { ticket } = task;
    if (!ledger.readyFrontier.includes(ticket) || tickets.has(ticket)) throw new Error('ticket-not-ready-or-duplicate');
    tickets.add(ticket);
    const ownedPaths = validateOwnedPaths(task.ownedPaths);
    if (!ownedPaths.length) throw new Error('missing-ownership');
    await checkCheckoutOwnership(active, { checkout: repo.root }, repo, ownedPaths);
    for (const path of ownedPaths) {
      const file = safePath(repo.root, join(repo.root, path), true);
      const normalized = key(path);
      if ([...owners].some(other => other === normalized || other.startsWith(normalized + '/') || normalized.startsWith(other + '/'))) throw new Error('overlapping-ownership');
      owners.add(normalized);
      if (existsSync(file)) inputs.add(path);
    }
    for (const input of validateOwnedPaths(task.inputs)) inputs.add(input);
    assignments.push({ ticket, ownedPaths });
  }
  const files = [...inputs].sort().map(path => ({ path, sha256: hash(readFileSync(safePath(repo.root, join(repo.root, path), true))) }));
  return { schema: 'booking-handoff/1', head, featureDir, assignments, files };
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function status(root) {
  const dir = safePath(root, join(root, existsSync(join(root, 'retry.json')) ? 'retry' : 'relay'));
  const file = join(dir, 'status.json');
  const result = existsSync(file) ? await readJson(file) : {};
  if (result.state !== 'finished') {
    const launch = join(root, dir.endsWith('retry') ? 'retry-pid.json' : 'pid.json');
    const pid = existsSync(launch) ? (await readJson(launch)).pid : null;
    if ([pid, result.pid, result.childPid].some(alive)) throw new Error('earlier-relay-alive');
  }
  return result;
}

async function verify(config, p) {
  const pin = await readJson(join(p.root, 'pin.json'));
  if (!isDeepStrictEqual(pin, await snapshot(config, pin.head))) throw new Error('stale-inputs');
  return pin;
}

export async function nextRun(config, commit, name, { resume = false } = {}) {
  const p = await paths(config, name);
  mkdirSync(p.runs, { recursive: true });
  return withLock(join(p.runs, 'launch.lock'), async () => {
    if (existsSync(p.retained) || (!resume && existsSync(p.root))) throw new Error('run-name-used');
    for (const item of readdirSync(p.runs, { withFileTypes: true })) {
      if (item.isDirectory() && existsSync(join(p.runs, item.name, 'pin.json'))) await status(join(p.runs, item.name));
    }
    if (resume) {
      if (existsSync(join(p.root, 'retry.json'))) throw new Error('retry-exhausted');
      if (existsSync(join(p.evidence, 'campaign.json'))) throw new Error('handoff-already-produced');
      await verify(config, p);
    } else {
      const pin = await snapshot(config, commit);
      mkdirSync(p.root, { mode: 0o700 });
      await save(join(p.root, 'pin.json'), pin);
    }
    const relayDir = join(p.root, resume ? 'retry' : 'relay');
    const relayConfig = join(p.root, resume ? 'retry.json' : 'relay.json');
    await save(relayConfig, { checkout: config.checkout, rulesFile: config.rulesFile, relayDir, evidence: p.evidence, config, name });
    const relay = join(dirname(campaignEntry), 'campaign-relay.mjs');
    const launch = spawnSync(process.execPath, [relay, 'start', relayConfig], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    if (launch.status !== 0) throw new Error('relay-launch-failed');
    const receipt = JSON.parse(launch.stdout);
    await save(join(p.root, resume ? 'retry-pid.json' : 'pid.json'), receipt);
    return { runRoot: p.root, ...receipt };
  });
}

async function handoff(evidence) {
  const root = dirname(evidence);
  const { config, name } = await readJson(join(root, existsSync(join(root, 'retry.json')) ? 'retry.json' : 'relay.json'));
  const p = await paths(config, name);
  if (p.evidence !== evidence) throw new Error('wrong-evidence-path');
  const pin = await verify(config, p);
  mkdirSync(p.evidence, { recursive: true, mode: 0o700 });
  await save(join(p.evidence, 'campaign.json'), pin);
}

export async function summarize(config, name) {
  const p = await paths(config, name);
  const result = await status(p.root);
  if (result.state !== 'finished' || result.exitCode !== 0) throw new Error('relay-not-successful');
  const pin = await verify(config, p);
  const evidence = await readJson(join(p.evidence, 'campaign.json'));
  if (!isDeepStrictEqual(evidence, pin)) throw new Error('evidence-mismatch');
  mkdirSync(dirname(p.retained), { recursive: true });
  mkdirSync(p.retained, { mode: 0o700 });
  await save(join(p.retained, 'campaign.json'), evidence);
  return { retained: p.retained, head: pin.head, assignments: pin.assignments, state: 'prepared' };
}

async function main(args) {
  const [command, file, value, name] = args;
  if (command === '--campaign' && file === '--evidence' && args.length === 3) return handoff(value);
  const config = await readJson(file);
  if (command === 'next-run' && args.length === 4) return nextRun(config, value, name);
  if (command === 'resume' && args.length === 3) return nextRun(config, null, value, { resume: true });
  if (command === 'summarize' && args.length === 3) return summarize(config, value);
  throw new Error('usage');
}

if (process.argv[1] && resolve(process.argv[1]) === campaignEntry) {
  main(process.argv.slice(2)).then(result => {
    if (result) console.log(JSON.stringify(result));
  }).catch(error => {
    // File and JSON errors may contain sensitive values.
    const reason = /^[a-z]+(?:-[a-z]+)*$/u.test(error.message) ? error.message : 'operation-failed';
    console.error('campaign-run: ' + reason);
    process.exitCode = 2;
  });
}
