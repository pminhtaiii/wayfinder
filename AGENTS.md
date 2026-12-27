# Flight Booking System

Start with the [context index](context/README.md). Read only the pages needed for the change. The [workflow](context/workflow.md) covers local development and coordinated work. Use [planning](context/planning.md) for new scope or a real contract gap.

## Project rules

- Preserve the user's working tree and keep maintenance separate from feature acceptance. Never publish, merge or deploy without authorization. Local tasks finish with local verification and an honest handoff.
- Coordinate implementation through workers with explicit paths, dependencies and acceptance criteria. Use [active tasks](context/active_task.md) for shared ownership. Keep raw evidence in the managed session. Never put credentials or traveler data in artifacts.
- Follow [code standards](context/code-standards.md) and [library guidance](context/library-docs.md). Check the installed Next.js version and relevant bundled guide before frontend changes. If `dist/docs` is absent, use the installed README and the project's existing App Router patterns.
- Use PowerShell on Windows. Prefer focused patches, inspect the diff and use the pinned workspace tools. Keep the canonical skills under `.agents/skills`. Run `pnpm sync:skills` to link Claude locally.
- Start with [the affected tests](context/testing.md). Protect existing E2E assertions, fixtures and runners. Get explicit approval before modifying them. Add independent tests freely. Keep external booking and payment effects disabled during verification.
- Report commands, outcomes, skipped checks and remaining risk. Stop after a repeated unresolved failure and explain the blocker. Use optional review and PR skills only when requested.

<!-- SPECKIT START -->
Feature 030 uses the [existing plan](specs/030-fulfillment-recovery-acceptance/plan.md) and [task ledger](specs/030-fulfillment-recovery-acceptance/tasks.md).
<!-- SPECKIT END -->
