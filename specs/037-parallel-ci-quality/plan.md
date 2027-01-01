# Delivery plan

Use the [scope](spec.md) and [common contract](contracts/decisions.md) for every ticket. Readiness describes dependencies only. Start 01, 02, 03 and 06 independently after authorization. Inventory discovery includes new files when rerun. Keep the first inventory report advisory until 09. Serialize shared workflow edits through 04 and 07 into 08 and finally 10. Refresh the inventory after integration.

| Deliverable | Blockers | Stories |
| --- | --- | --- |
| [01 Measure the cost of a green PR](tickets/01-timings.md) | None | 1 |
| [02 Find tests outside the pipeline](tickets/02-inventory.md) | None | 2 |
| [03 Reject incomplete fulfillment runs](tickets/03-evidence.md) | None | 4 |
| [04 Run omitted web tests on relevant PRs](tickets/04-web.md) | 02 | 3 |
| [05 Exercise isolated fulfillment workers locally](tickets/05-workers.md) | 03 | 5 |
| [06 Prove traveler outcomes across replay and refusal](tickets/06-journeys.md) | None | 8 |
| [07 Offer bounded parallel E2E with one verdict](tickets/07-parallel.md) | 05, 06 | 4, 5, 6, 8 |
| [08 Avoid repeating equivalent smoke work](tickets/08-smoke.md) | 04, 07 | 7 |
| [09 Expose scheduled coverage and enforce inventory](tickets/09-regression.md) | 02, 04, 06 | 2, 9 |
| [10 Decide whether parallel CI should become default](tickets/10-rollout.md) | 01, 08, 09 | 1, 10 |

## Comparison protocol

Use approved Actions exports only. For the same tested SHA, event, selected suites, runner class and cache conditions, compare serial with two and four browser partitions. Allow at most four simultaneous fulfillment workers including API jobs. Schedule longest tasks first. Preserve the serial command and all existing service gates. For opt-in manual comparisons run the full E2E workflow on the same ref for each width. Include equivalent runtime, contributor and metadata job timings from that SHA in each modeled PR result. Show modeled and observed data separately.

Measure wall time from earliest workflow creation to last required completion. Report initial queue delay separately from job execution and dependency waits. Sum each job's started-to-completed seconds across all attempts including setup, cancellation and reruns and divide by 60 for runner-minutes. Report superseded commits separately. Flag missing timestamps or inconsistent inputs. Never claim billing savings from runner time alone.

Screen with one matched comparison per width. Only benchmark promising widths further with explicit run authorization. Require at least 20 complete matched pairs per candidate, covering at least three relevant commits. Report nearest-rank median and p95 for elapsed time and mean total runner-minutes. Missing pairs, unknown queue data or unverified required names give insufficient data. Report failures and retries even when comparing successful durations. Hold on any coverage mismatch, candidate-only failure, retry, cleanup failure or added mean compute. Require a faster median at or below six minutes and p95 at or below nine minutes. Prefer lowest median then lower compute. These are targets, not forecasts.

## Verification and rollback

Each ticket adds the named executable contract test and demonstrates the real behavior where applicable. Run `node --test tests/ci/037-*.test.mjs` with shell expansion or explicit filenames, plus relevant existing contracts such as `node --test tests/ci/ci-workflow.contract.test.mjs tests/ci/fulfillment-acceptance.contract.test.mjs tests/ci/e2e-financial-evidence.test.mjs` on the implementation baseline. Run actionlint for YAML changes. Exercise scheduled and PR event fixtures offline before any authorized live comparison. Keep controlled services isolated even in negative tests.

Keep one workflow default selecting serial or an approved width. On observed parity loss, increased compute or missed latency targets over the first 20 comparable PRs, restore serial via a reviewed default change, rerun the entire candidate and retain the failure record. Never combine partial parallel evidence with a serial retry. Publication and remote operations require separate authority.
