# 03: Preserve scanner decisions across scan modes

**What to build:** Contributors get the same target selection, findings and process result when the scanner is reorganized.

**Blocked by:** None (can start immediately)

**Status:** done

[Stories 8–9 and 10](../spec.md#user-stories) · [Decisions and authorization](../contracts/decisions.md)

## Acceptance

- [x] Compare default origin/main selection with explicit comparison inputs on controlled history. Missing refs must remain a visible failure. Verify selected files and exclusions.
- [x] Exercise primary and fallback modes separately. Compare normalized findings, fingerprints, counts, diagnostics and exit codes with each mode’s baseline for clean and unsafe samples.
- [x] Compare equivalent findings under valid, expired and malformed exceptions. Verify non-bypassable findings still block. Keep baseline validation and invalid-report behavior intact.
- [x] Simulate missing scanner and invalid input. Preserve existing fallback eligibility and failure codes. Run consecutive scans with different inputs and verify no finding or exception leaks to the next run.
- [x] Run the [complete staged checks](../contracts/decisions.md#isolation-and-verification) with the split included. Each implementation file fits 20,000 bytes. Preserve existing tests and hook behavior.

## Ownership and verification

Under `scripts/security/` own run-sast.mjs and new sast/*.mjs. Also own new tests/security/sast-policy.test.mjs. Keep all other files read-only. Coordinate any expansion first.

Separate target selection, SARIF interpretation, fallback detectors and finding policy. Preserve existing exports and command flags. Use temporary local Git histories, injected scanner results and existing safe and unsafe samples. No downloads or CI changes.

Add independent characterization cases first. Run these checks before and after extraction with external effects disabled. Stop on baseline conflicts with the agreed safeguards.

```powershell
node --test tests/security/sast-runner.test.mjs tests/security/sast-policy.test.mjs
```

## Local verification

All 47 local tests passed before and after extraction. Export names, constants, two invalid CLI invocations and three SARIF parsing cases matched the original. Hosted enforcement was outside this check. The existing fallback report writer reads line instead of startLine and tests title-case severity against normalized uppercase values. Report correction remains separate from this behavior-preserving split.
