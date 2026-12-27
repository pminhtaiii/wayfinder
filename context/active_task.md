# Shared assignments

The primary checkout stores current assignments in ignored `.agent-work/state/active-tasks.json`. The [feature checkpoint](active-feature.md) tracks delivery separately.

```powershell
node scripts/agents/active-task.mjs list --compact
pnpm agent:work list
node scripts/agents/active-task.mjs render
```

Use [the CLI guide](../docs/agents/active-task-handoff.md) for registration, path ownership, handoff verification, interruption and reassignment. Store temporary files and review evidence under the [managed workspace](../docs/agents/workspace.md). Preserve other owners' work. Do not clear a lock solely because it is old.
