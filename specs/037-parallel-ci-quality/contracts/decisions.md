# Decisions and authority

The user delegated a one-pass local spec and ticket breakdown for faster, less costly CI with E2E first. The following design and numerical thresholds are planning choices. Plan review does not authorize implementation, publishing issues, remote runs, merge or deployment. Obtain explicit approval before editing existing E2E runners, assertions or fixtures, including workflow changes that alter protected execution. New isolated tests may be added during authorized implementation.

## Evidence

Use the base policy and an independently reviewed expected inventory. Inventory changes require protected review. Keep the existing 56 browser IDs at the reference revision and all API cases including A20. Use (lane, variant) identities because API and browser intentionally overlap. Partition whole independent cases deterministically by measured duration, with stable ID tie breaking and equal weights for unknown durations. Keep coupled sequences together.

Bind a versioned manifest and worker outputs to the exact tested SHA, workflow run ID, attempt, lane, partition and inventory digest. Each assigned worker must exit successfully, supply exactly its assigned IDs once with passed status, retry zero and completed teardown. Validate all outputs against the independent manifest, existing financial evidence checks and scheduler conclusions. Reject missing, duplicate, unexpected, malformed, stale, skipped, cancelled or retried results. Require a full fresh attempt on rerun. Never accept log text as proof. Preserve the legacy serial contract via an adapter. An explicit successful irrelevant decision alone permits an empty set.

## Safety and ownership

Each concurrent worker owns its database, local services, clock, simulator journal, ports, temporary state and output. Deny external booking and payment traffic. Use synthetic records. Teardown must be bounded, verified and scoped to owned resources even on failure. Cancelled jobs cannot pass. Use disposable runners and test interrupted cleanup. Transfer only allowlisted evidence fields, never secrets, traveler data, raw traces or unfiltered logs. Treat PR outputs as data, never executable inputs. Keep read-only permissions.

Serialize edits to shared workflows in ticket order where specified. Each ticket owns its named independent test. The coordinator checks actual main paths and existing required checks before dispatch. Stop on incompatible upstream changes.
