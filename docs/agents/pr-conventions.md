# Branch and PR conventions

This is the single source of truth for new contributor work (Option A). It preserves the `feat/` interface used by the [PR workflow](pr-workflow.md) and [public publication](paired-publication.md).

## Feature branches

Use `feat/scope-short-description`, for example `feat/tooling-pr-conventions` or `feat/uc03-validate-repair`.

- `scope` is one lowercase alphanumeric token starting with a letter, such as `uc01`, `uc03`, `uc04`, `uc05`, `tooling` or `infra`.
- `short-description` is concise lowercase kebab-case and describes one objective.

Feature PR metadata accepts `development` and `main`. Use `development` for Booking integration work. Before creating a branch, fetch the intended base and inspect local branches, live heads on origin and all PR history. Select an unused full branch name. New names have no numeric prefix. Spec Kit directory numbers are independent. Historical branches retain their names.

The optional `pr-workflow.mjs` publication helper still targets `main`. Its `preflight` checks branch syntax, freshness and dirty paths. The first `publish` and `prepare-next` enforce the scoped branch name and check live heads and paginated PR history. For a PR targeting `development`, select the base explicitly in GitHub.

## PR titles

For an explicitly requested release promotion, the same repository's `development` branch may target `main`. Use `development: <action-summary>` and the same three-section description below. The CI event adapter checks the repository identity. Opening a promotion PR does not authorize merging it.

Use `<branch-name>: <action-summary>`. The summary has 1–80 characters, occupies one line, and has no surrounding whitespace. Start with a clear lowercase action verb: `add`, `implement`, `fix`, `refactor`, `standardize`, `document`, `update`, `remove`, `preserve`, `prevent`, `support`, `configure`, `migrate`, `validate`, `test`, `improve`, `tighten`, `enforce`, `restore`, `repair`, `freeze` or `gate`.

Describe the resulting behavior, for example `feat/tooling-pr-conventions: standardize naming and public main targets`. The title prefix must exactly match the branch name, including its scope and description. Avoid generic summaries such as “tooling changes”.

## PR descriptions

Use the [PR body skill](../../.agents/skills/pr/SKILL.md) with exactly these three level-two sections, in order:

| Section | Required content |
|---|---|
| `Summary` | What changes, why, and the affected scope; use a small diff sketch or diagram when useful. |
| `Evidence` | Actual test commands/results, before/after behavior, verification evidence and remaining limits. Distinguish failed or unrun checks. |
| `Merge Danger` | `**Door:**` (rollback/reversibility) and `**Blast Radius:**` (affected consumers and integration risks). |

Keep prose brief, professional and consistent with the [glossary](../../GLOSSARY.md). All three sections need explanatory text; fenced code examples do not supply section headings. Helpers validate structure, not the truth of claims: the coordinator must verify evidence against the final diff. Public content must preserve the [privacy boundary](paired-publication.md#privacy-and-configuration).

## Historical compatibility

Readers for status, review, recovery and completion retain the historical `feat/NNN-description` syntax and short-summary rules. Existing retained PR identities or publication intents without a convention version can resume without renaming or rewriting old descriptions. Version 1 records retain their numbered naming and inventory rules; new publication records version 2 with unnumbered naming and full-name inventory. Retries and repairs retain their recorded version and PR identity. A missing record is never permission to reset a PR's accounting.
