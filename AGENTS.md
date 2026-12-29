# Flight Booking System

Start with the [context index](context/README.md). Read only the pages needed for the change. The [workflow](context/workflow.md) covers local development and coordinated work. Use [planning](context/planning.md) for new scope or a real contract gap.

## Default contributor role

Coordinate the request unless assigned a narrower role. Handle indivisible work directly. For delegated work, own scope, dependency order, acceptance criteria, recovery, integration and the final handoff. Workers report gaps and cannot change their own acceptance contract. A ticket status or a green check never grants publication authority.

Use one route for new work. Fetch origin/main, create a fresh feat/scope-description branch and target main directly when a PR is requested. Preserve an existing checkout and inspect its state before switching. See [input readiness](context/workflow.md#input-readiness) and [branch conventions](docs/agents/pr-conventions.md).

## Project rules

- Preserve the user's working tree and keep maintenance separate from feature acceptance. Never publish, merge or deploy without authorization. Local tasks finish with local verification and an honest handoff.
- Coordinate implementation through workers with explicit paths, dependencies and acceptance criteria. Use [active tasks](context/active_task.md) for shared ownership. Keep raw evidence in the managed session. Never put credentials or traveler data in artifacts.
- Follow [code standards](context/code-standards.md) and [library guidance](context/library-docs.md). Check the installed Next.js version and relevant bundled guide before frontend changes. If `dist/docs` is absent, use the installed README and the project's existing App Router patterns.
- Use PowerShell on Windows. Prefer focused patches, inspect the diff and use the pinned workspace tools. Keep the canonical skills under `.agents/skills`. Run `pnpm sync:skills` to link Claude locally.
- Start with [the affected tests](context/testing.md). Protect existing E2E assertions, fixtures and runners. Get explicit approval before modifying them. Add independent tests freely. Keep external booking and payment effects disabled during verification.
- Report commands, outcomes, skipped checks and remaining risk. After two failures with the same underlying cause, stop repeating the same attempt. Investigate the root cause, collect diagnostic evidence, and pursue a materially different recovery approach. Continue independent work in parallel. Escalate to the user only when further progress requires a decision, authorization, unavailable dependency, or external access. Never weaken acceptance criteria to obtain a passing result. Use optional review and PR skills only when requested.

<!-- SPECKIT START -->
For workflow maintenance use the [contributor plan](specs/031-contributor-workflow/plan.md) and [ticket ledger](specs/031-contributor-workflow/tickets/).
<!-- SPECKIT END -->
