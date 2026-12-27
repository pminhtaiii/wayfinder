# Booking CI rollout

Review the five workflows in `.github/workflows/` together. Contributor checks cover repository tooling. Runtime checks retain the Booking application gates. The intake workflow covers agent and chat changes. PR metadata checks enforce naming and descriptions. The [E2E workflow](e2e.md) protects browser and integration coverage.

Before requiring new checks on GitHub, verify their names and conclusions on a pull request to `main`. Check both an application change and a documentation change. Confirm skipped tiers and protected paths match the policy. Keep the existing required checks until their replacements report reliably. A repository administrator applies branch protection separately.

Use only evidence from this repository and the commit being reviewed. Do not reuse historical runs from another project.

## Local setup

Use Node 24 for the contributor suite, matching GitHub Actions. Run `pnpm sync:skills` to link Claude to the canonical skills and `pnpm check:skills` to verify the link.

On a fresh checkout run `pnpm setup:hooks` to enable the local hook. The installer preserves existing custom hook paths. The hook checks whitespace and enforces a 20,000-byte limit for applicable staged files. The [size policy](../../scripts/ci/check-staged-file-size.mjs) sets separate limits for skill documentation, workflow YAML, Spec Kit scripts and the historical archive. Verify the installed path with `git config --local --get core.hooksPath` and run `git hook run pre-commit` against the staged change.

Check the runtime and contributor test results alongside the four checks listed in `.github/branch-protection.json`. The local file describes the proposed configuration. It does not configure GitHub.
