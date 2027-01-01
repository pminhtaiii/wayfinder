import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { dataDirectory, git, readJson, repository } from './agent-store.mjs';
import { reservedWindowsNamePattern } from './agent-work-session.mjs';
import { validateOwnedPaths, validateSessionRef } from './owned-handoff.mjs';

const exec = promisify(execFile);
const usage =
  'Usage: node scripts/agents/start-workers.mjs --session YYYY-MM-DD/id --workers file.json';

function validateWorkers(workers) {
  if (!Array.isArray(workers) || !workers.length)
    throw new Error('Expected a nonempty worker array.');
  const seen = new Set();
  for (const { id, task, summary, paths } of workers) {
    if (
      typeof id !== 'string' ||
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) ||
      id.length > 64 ||
      reservedWindowsNamePattern.test(id) ||
      seen.has(id)
    )
      throw new Error('Expected unique lowercase worker slugs.');
    seen.add(id);
    if (
      typeof task !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task) ||
      typeof summary !== 'string' ||
      !summary.trim() ||
      summary.startsWith('--') ||
      !validateOwnedPaths(paths).length
    )
      throw new Error('Expected task, summary and owned paths for ' + id);
  }
}

// Only queue registry commands. Let independent Git checkouts run concurrently.
function metadataQueue() {
  let pending = Promise.resolve();
  return (name, ...args) => {
    const result = pending.then(async () => {
      const file = fileURLToPath(new URL(name + '.mjs', import.meta.url));
      for (const pause of [100, 250, 500, 1000, 2000, 0]) {
        try {
          return await exec(process.execPath, [file, ...args], { windowsHide: true });
        } catch (error) {
          if (!pause || !error.stderr?.startsWith('Agent data file is busy;')) throw error;
          await delay(pause);
        }
      }
    });
    pending = result.catch(() => {});
    return result;
  };
}

async function main() {
  const { values } = parseArgs({
    options: { session: { type: 'string' }, workers: { type: 'string' } },
  });
  if (!values.session || !values.workers) throw new Error(usage);
  const workers = await readJson(values.workers);
  validateWorkers(workers);
  const repo = await repository(process.cwd());
  const integration = git(repo.root, ['symbolic-ref', 'HEAD']).stdout.trim();
  const base = git(repo.root, ['rev-parse', 'HEAD']).stdout.trim();
  const session = validateSessionRef(values.session);
  const area = await dataDirectory(repo, 'worktrees');
  const sessionDir = join(repo.primary, '.agent-work', session);
  if ((await realpath(sessionDir)) !== sessionDir)
    throw new Error('Session directory must not be linked.');
  const marker = await readJson(join(sessionDir, 'session.json'));
  if (
    marker.schemaVersion !== 1 ||
    marker.workspace !== 'flight-booking-system-root' ||
    marker.date + '/' + marker.id !== session ||
    marker.status !== 'active'
  ) {
    throw new Error('Start the specified session in the primary checkout first.');
  }
  const receipts = await dataDirectory(repo, 'worktree-receipts');
  const metadata = metadataQueue();
  const reports = await Promise.all(
    workers.map(async ({ id, task, summary, paths }) => {
      const path = join(area, id);
      const branch = 'feat/tooling-' + id;
      const identity = ['--owner', id, '--task', task];
      const report = { id, path, branch, session, ready: false };
      let step = 'preflight';
      try {
        for (const target of [path, join(receipts, id + '.json')]) {
          const existing = await lstat(target).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (existing) throw new Error('Worker path or receipt already exists. Use a new ID.');
        }
        if (
          git(repo.root, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], true)
            .status !== 1
        ) {
          throw new Error('Cannot create a fresh worker branch. Use a new ID.');
        }
        step = 'reserve';
        await metadata(
          'active-task',
          step,
          ...identity,
          '--root',
          repo.root,
          '--session',
          session,
          '--base-sha',
          base,
          '--summary',
          summary,
          '--next',
          'Implement and verify ' + task,
          ...paths.flatMap((path) => ['--owned-path', path]),
        );
        step = 'create';
        await exec('git', ['worktree', 'add', '-q', '-b', branch, path, base], {
          cwd: repo.root,
          windowsHide: true,
        });
        step = 'bind';
        await metadata('active-task', step, ...identity, '--root', repo.root, '--worktree', path);
        step = 'register';
        await metadata(
          'agent-worktree',
          step,
          ...identity,
          '--root',
          repo.primary,
          '--session',
          session,
          '--id',
          id,
          '--path',
          path,
          '--integration-ref',
          integration,
        );
        // Registration must succeed before the persistent readiness receipt is written.
        step = 'edit-ready';
        await metadata('active-task', step, ...identity, '--root', path);
        report.ready = true;
      } catch (error) {
        report.error = (error.stderr || error.message).trim();
        report.step = step;
        console.error(
          id +
            ' failed at ' +
            step +
            ': ' +
            report.error +
            ' Inspect retained state with recovery-report.mjs before retrying.',
        );
        process.exitCode = 1;
      }
      return report;
    }),
  );
  console.log(JSON.stringify(reports, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
