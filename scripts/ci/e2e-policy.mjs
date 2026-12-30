import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
/** Protected E2E changes require sign-off on GitHub. CI runs the copy from the PR base. */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const guarded =
  /^(?:apps\/(?:web\/(?:tests\/|scripts\/run-playwright\.mjs$)|api\/test\/)|tests\/smoke\/|scripts\/(?:ci\/(?:run-smoke-sanity|e2e-policy)|agents\/e2e-completion)\.mjs$|tests\/ci\/e2e-policy\.test\.mjs$|\.github\/workflows\/end-to-end\.yml$)/i;
const enforcement = new Set([
  'scripts/ci/run-fulfillment-acceptance.mjs',
  'scripts/ci/fulfillment-evidence.mjs',
  'scripts/ci/fulfillment-reporter.cjs',
  'scripts/ci/playwright.fulfillment-acceptance.config.cjs',
  'tests/ci/e2e-financial-evidence.test.mjs',
  'tests/ci/fulfillment-acceptance.contract.test.mjs',
  'apps/web/scripts/run-node-tests.mjs',
  'scripts/ci/e2e-journeys.json',
  'scripts/ci/e2e-journeys.mjs',
  'scripts/ci/journey-reporter.cjs',
  'scripts/ci/quality-storage.mjs',
  'scripts/ci/run-quality.mjs',
  'tests/ci/e2e-journeys.test.mjs',
  '.githooks/pre-commit',
  'scripts/agents/verification-receipt.mjs',
  'scripts/agents/pr-workflow-status.mjs',
  'scripts/agents/pr-workflow.mjs',
  'scripts/agents/merge-pr.mjs',
]);
const protectedPath = path => guarded.test(path) || enforcement.has(path);
export function relevant(paths) {
  return paths.some(
    path =>
      protectedPath(path) ||
      /^(?:apps\/|packages\/|config\/|docker-compose\.yml$|uv\.lock$|pyproject\.toml$|package\.json$|pnpm-(?:lock|workspace)\.yaml$|tsconfig.*\.json$|\.githooks\/|scripts\/agents\/verification-receipt\.mjs$)/i.test(path),
  );
}
export function protectedScriptsChanged(before, after) {
  return Object.keys(before).some(key => /^test(?::(?:e2e|interface|checkout|system|smoke|sanity)(?::|$)|$)/.test(key) && before[key] !== after[key]);
}
// Git --no-renames represents a move as deletion plus addition.
export function protectedChanges(fields, base = 'HEAD', head = '') {
  const changed = [];
  if (fields.length % 2) throw Error('Malformed staged diff');
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === 'A') continue;
    const path = fields[i + 1];
    if (protectedPath(path)) changed.push(path);
    if (['package.json', 'apps/api/package.json', 'apps/web/package.json'].includes(path)) {
      const scripts = ref => JSON.parse(git('show', ref + ':' + path)).scripts ?? {};
      const before = scripts(base);
      const after = fields[i] === 'D' ? {} : scripts(head);
      if (protectedScriptsChanged(before, after)) changed.push(path);
    }
  }
  return changed;
}
// GitHub disallows approving your own review. The PR author signs off in a
// standalone PR conversation comment, explicitly naming the reviewed commit.
export function approved(comments, head, author) {
  if (!author || !/^[a-f0-9]{40}$/.test(head)) return false;
  const decision = comments.findLast(
    c =>
      c.author?.__typename === 'User' &&
      c.author.login?.toLowerCase() === author.toLowerCase() &&
      ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.authorAssociation) &&
      [`/approve-e2e ${head}`, `/revoke-e2e ${head}`].includes(c.body?.trim()),
  );
  return decision?.lastEditedAt === null && decision.body.trim() === `/approve-e2e ${head}`;
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
function changes(...args) {
  const out = git('diff', '--no-renames', '--name-status', '-z', ...args, '--');
  return out ? out.slice(0, -1).split('\0') : [];
}
// lastEditedAt records edits even when a comment was changed within the same second.
export function reviewComments(repository, number, run = execFileSync) {
  const [owner, name] = repository.split('/');
  const query = `query($owner:String!, $name:String!, $number:Int!, $endCursor:String) {
    repository(owner:$owner, name:$name) {
      pullRequest(number:$number) {
        comments(first:100, after:$endCursor) {
          nodes { author { __typename login } authorAssociation lastEditedAt body }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }`;
  const pages = JSON.parse(
    run('gh', ['api', 'graphql', '--paginate', '--slurp', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'number=' + number], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  return pages.flatMap((page, index) => {
    const comments = page.data?.repository?.pullRequest?.comments;
    if (page.errors?.length || !Array.isArray(comments?.nodes) || comments.pageInfo?.hasNextPage !== index < pages.length - 1) throw Error('Incomplete GitHub PR comment history');
    return comments.nodes;
  });
}
function ci() {
  const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
  if (!pr || !Number.isSafeInteger(pr.number) || !pr.user?.login || ![pr.head.sha, pr.base.sha].every(s => /^[a-f0-9]{40}$/.test(s)) || git('rev-parse', 'HEAD').trim() !== pr.head.sha)
    throw Error('Invalid pull request candidate');
  const fields = changes(pr.base.sha + '...' + pr.head.sha);
  const files = protectedChanges(fields, git('merge-base', pr.base.sha, pr.head.sha).trim(), pr.head.sha);
  if (files.length) {
    if (!approved(reviewComments(process.env.GITHUB_REPOSITORY, pr.number), pr.head.sha, pr.user.login))
      throw Error(`The PR author must review protected E2E changes and comment /approve-e2e ${pr.head.sha} before rerunning this job.`);
  }
  appendFileSync(process.env.GITHUB_OUTPUT, 'relevant=' + relevant(fields.filter((_, i) => i % 2)) + '\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === 'ci') ci();
  else throw Error('Expected ci. Review protected changes on GitHub.');
}
