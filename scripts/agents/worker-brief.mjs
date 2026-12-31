import { lstatSync, readdirSync } from 'node:fs';
import { validateTicketLedger } from './planning-ticket-ledger.mjs';

class BriefError extends Error {}

function required(value) {
  if (!value?.trim()) throw new BriefError('Invalid ticket fields.');
  return value.trim();
}

// Keep wrapped paragraphs together, with each ticket label and checklist item on its own line.
function unfold(text) {
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    if (!lines.at(-1) || !line.trim() || /^(?:#+ |\*\*[^*]+:\*\*|- \[[ xX]\]|Run `)/.test(line)) {
      lines.push(line.trimEnd());
    } else {
      lines[lines.length - 1] += ' ' + line.trim();
    }
  }
  return lines.join('\n');
}

function brief(ticket, ledger, feature, assignment) {
  const unfinished = ticket.blockers.filter(
    (id) => ledger.tickets.find((item) => item.id === id).status !== 'done',
  );
  const [details, ownership] = ticket.body
    .split(/^## Ownership and verification[ \t]*\r?$/m)
    .map(unfold);
  const heading = required(details.match(/^# (\d+: .+)$/m)?.[1]);
  if (!heading.startsWith(ticket.id + ': ') || !ownership)
    throw new BriefError('Invalid ticket heading or ownership section.');
  const objective = required(details.match(/^\*\*What to build:\*\*[ \t]*(.+)$/m)?.[1]);
  const checks = required(details.match(/^- \[[ xX]\] [ \t]*\S.*$/gm)?.join('\n'));
  const paths = required(
    ownership
      .match(/\bOwn[ \t]+(.+)$/m)?.[1]
      ?.trim()
      .replace(/\.$/, ''),
  );
  const command = required(ownership.match(/^Run `([^`\r\n]+)`/m)?.[1]);
  return `Ticket: ${heading}
Status: ${ticket.status}
Unfinished blockers: ${unfinished.join(', ') || 'None'}
Objective: ${objective}
${checks}
Owned paths: ${paths}
Verify: ${command}
${feature}/spec.md
${feature}/contracts/decisions.md
Other context omitted. Full ticket: ${assignment}
Confirm authorization and ownership before starting.
`;
}

async function main() {
  const [, , flag, path] = process.argv;
  const feature = path?.match(
    /^(specs\/[a-z0-9]+(?:-[a-z0-9]+)*)\/tickets\/\d{2,}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/,
  )?.[1];
  if (flag !== '--ticket' || process.argv.length !== 4 || !feature || path.length > 1024) {
    throw new BriefError('Unsafe path. Use --ticket specs/<feature>/tickets/NN-slug.md.');
  }
  for (const dir of ['specs', feature, feature + '/tickets', feature + '/contracts']) {
    if (!lstatSync(dir).isDirectory()) throw new BriefError('Unsafe feature directory.');
  }
  if (!lstatSync(feature + '/spec.md').isFile()) throw new BriefError('Unsafe spec.md.');
  for (const entry of readdirSync(feature + '/tickets', { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new BriefError('Unsafe linked ticket.');
  }
  if (!lstatSync(feature + '/contracts/decisions.md', { throwIfNoEntry: false })?.isFile())
    throw new BriefError('Missing or unsafe decisions.md.');
  const ledger = await validateTicketLedger(feature);
  if (ledger.status !== 'passed') throw new BriefError('Invalid ticket ledger.');
  const ticket = ledger.tickets.find((item) => feature + '/' + item.file === path);
  if (!ticket) throw new BriefError('Ticket missing from ledger.');
  const assignment = 'pnpm agent:context assignment --ticket ' + path;
  const output = brief(ticket, ledger, feature, assignment);
  if (Buffer.byteLength(output) > 4096) {
    throw new BriefError('Brief exceeds 4096 bytes. Use ' + assignment);
  }
  process.stdout.write(output);
}

main().catch((error) => {
  console.error(
    error instanceof BriefError
      ? error.message
      : 'Cannot read feature files. Check spec.md, tickets and contracts/decisions.md.',
  );
  process.exitCode = 1;
});
