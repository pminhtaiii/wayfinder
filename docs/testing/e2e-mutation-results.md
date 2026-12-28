# Controlled browser regression checks

Feature 032 ticket 10 covers four deliberate defects. These results were collected before porting to main, in the working copy based on `a5bf6915` with the fare and hydration fixes. Line numbers refer to that copy. The isolated booking snapshot has SHA-256 digest `3f6643fdf4681fe97d98b29993f80aef18b5a582d838be01b523bcef46917806` over the selected source paths and their file digests. The browser cases and assertions stayed unchanged. Each run created its own disposable storage and used controlled airline and payment providers.

## Procedure

Start with the [local prerequisites](e2e-coverage.md#run-the-added-journeys). In a disposable source copy, run the booking command below. Change one behavior at a time, run the command with only the corresponding filename, then restore the source and check its contents before proceeding. Run the booking group again after restoration. Run replay separately because it starts a local agent and model fixture.

```powershell
node scripts/ci/run-quality.mjs profile-ownership.spec.ts search-intent.spec.ts cancellation-refund.spec.ts
node scripts/ci/run-quality.mjs chat-replay.spec.ts
```

## Evidence

The clean booking baseline and restored run each passed 11 of 11 cases with exit code 0. All three booking mutations exited 1 at the expected assertions. The test commands disable retries. Only a failure of the intended assertion counts as detection.

| Change in the isolated copy | Expected signal | Observed |
| --- | --- | --- |
| Omit the given name on profile creation in profile.service.ts | Stored name and email must match | All three profile cases failed at profile-ownership.spec.ts line 66. Source restored. |
| Advance directly to extras on a changed fare in PassengerFormClient.tsx | Extras must stay hidden until acceptance | Only the consent case failed at search-intent.spec.ts line 197. The other three passed. Source restored. |
| Count a repeated settlement again in payment-webhook.service.ts | One credit for the original amount | Only the signed settlement case failed at cancellation-refund.spec.ts line 424. The other three passed. Source restored. |
| Leave a claimed handoff reusable in booking-intent.service.ts | Zero unconsumed handoffs after the winner receives its response | The database assertion failed at chat-replay.spec.ts line 147. The clean and restored runs each passed one case. |

Replay used isolated snapshot `0c162a59a7c6280bd037f44bfc0b3f1e776dddaf234244cca90fbabeac9ff167`. The mutation cleared the claim without recording consumption. Exit codes were 0, 1 and 0. Earlier development-server timeouts and ambiguous alert selection were inconclusive. The production-build runs retained the 180-second case limit and zero retries.
