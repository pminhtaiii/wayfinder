# Shared assignments

The primary checkout stores current assignments in ignored `.agent-work/state/active-tasks.json`. The [feature checkpoint](active-feature.md) tracks delivery separately.

```powershell
node scripts/agents/active-task.mjs list --compact
pnpm agent:work list
node scripts/agents/active-task.mjs render
```

A campaign proposal is advisory. Reserve new worktrees against freshly fetched origin/main. Never reinterpret a stale reservation as a main pin. For an existing checkout preserve its identity, confirm the owner and use the existing-checkout lifecycle. Use [local campaigns](../docs/agents/workspace.md#local-campaigns) to prepare ticket batches.

Use [the CLI guide](../docs/agents/active-task-handoff.md) for registration, path ownership, handoff verification, interruption and reassignment. Store temporary files and review evidence under the [managed workspace](../docs/agents/workspace.md). Preserve other owners' work. Do not clear a lock solely because it is old.
