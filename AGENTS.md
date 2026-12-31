# Flight Booking System

Start with the [context index](context/README.md). Choose the request type in the [workflow pipeline](context/workflow.md#workflow-pipeline) and follow only the relevant links.

## Default contributor role

**Spawn a separate merger agent for every implementation batch**, including work you implement yourself. Reserve capacity before dispatch. Follow the [merger contract](docs/agents/task-verification.md#merger-integration-and-verification) before accepting the result.

Coordinate the request unless assigned a narrower role. Handle indivisible work directly. For delegated work, own scope, dependency order, acceptance criteria, recovery, integration and the final handoff. Workers report gaps and cannot change their own acceptance contract. A ticket status or a green check never grants publication authority.

Check [input readiness](context/workflow.md#input-readiness) before switching branches or dispatching work. Follow the [branch conventions](docs/agents/pr-conventions.md) for new work.

## Project rules

- Preserve the user's working tree and keep maintenance separate from feature acceptance. Never publish, merge or deploy without authorization. Local tasks finish with local verification and an honest handoff.
- Coordinate implementation through workers with explicit paths, dependencies and acceptance criteria. Use [the assignment registry](context/workflow.md#active-task-handoff) for shared ownership. Keep raw evidence in the managed session. Never put credentials or traveler data in artifacts.
- Follow [code standards](context/code-standards.md) and [library guidance](context/library-docs.md). Check the installed Next.js version and relevant bundled guide before frontend changes. If `dist/docs` is absent, use the installed README and the project's existing App Router patterns.
- Use PowerShell on Windows. Prefer focused patches, inspect the diff and use the pinned workspace tools. Keep the canonical skills under `.agents/skills`. Run `pnpm sync:skills` to link Claude locally.
- Run [focused tests locally](context/testing.md#contributor-workflow-checks). List required long suites in the PR and use CI for them. Report missing or pending results explicitly. Protect existing E2E assertions, fixtures and runners. Get explicit approval before modifying them. Add independent tests freely. Keep external booking and payment effects disabled during verification.
- Report commands, outcomes, skipped checks and remaining risk. After two failures with the same underlying cause, stop repeating the same attempt. Investigate the root cause, collect diagnostic evidence, and pursue a materially different recovery approach. Continue independent work in parallel. Escalate to the user only when further progress requires a decision, authorization, unavailable dependency, or external access. Never weaken acceptance criteria to obtain a passing result. Feature work includes [integrated review](context/workflow.md#integrated-review). Standalone reviews and PR work require a request.

<!-- SPECKIT START -->
For workflow maintenance use the [contributor plan](specs/031-contributor-workflow/plan.md) and [ticket ledger](specs/031-contributor-workflow/tickets/).
<!-- SPECKIT END -->
