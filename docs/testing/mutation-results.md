# Payment fulfillment mutation experiment

The experiment covers the booking status persisted after final passenger validation fails, the recovery lease renewal boundary, and numeric precision of the authorization margin before supplier order creation. The baseline is `7076a82fb0d9895e31579d4263f5acb66849d798` with the workflow migration in the working tree.

## Reproduction

Use Node 24 with the installed workspace dependencies, built shared package and generated Prisma client. Run from the repository root in PowerShell. Supply a local, ignored output directory outside the source trees.

```powershell
node scripts\mutation\fulfillment.mjs .scratch\mutation --original-suite
node scripts\mutation\fulfillment.mjs .scratch\mutation --boundary-only
node scripts\mutation\fulfillment.mjs .scratch\mutation
```

The first command selects the existing recovery and payment saga suites. The second runs the two new precision assertions alone against the original code and one mutant. The last command is an optional combined run. Each invocation creates a fresh source copy, links installed dependencies, and retains hashes, Jest JSON and logs in its printed directory. The API task runner takes its own lock there. The runner changes one expression at a time and restores it in the copy. It uses synthetic configuration values, the repository network guard, and ts-jest with isolated modules. Type checking is a separate gate.

There was no pinned Stryker installation in the checkout. This is a targeted experiment with explicit replacement expressions, not a Stryker score. Inspect the failed assertions in each report before classifying a kill. The runner exits successfully when it has collected valid results, including survivors.

## Findings

Both original suites passed all 81 tests in 189.849 seconds with exit 0. The new boundary suite passed both tests in 60.503 seconds with exit 0. These runs used Node 24.14.0 and Jest 29. The original, unmodified TypeScript configuration also passed the two original suites in 391.104 seconds before the runner rejected a nonunique replacement. The corrected replacement selects the passenger validation branch only.

| Mutated location | Exact change | Selected suite | Result | Jest exit | Elapsed |
| --- | --- | --- | --- | --- | --- |
| payment-fulfillment.saga.ts line 533 | `paymentAttemptCount < 2` to `paymentAttemptCount <= 2` | Existing saga | Killed. The expired-document case expected persisted `CANCELLED` on attempt two and received `AWAITING_PAYMENT`. The other 70 tests passed. | 1 | 75.095 s |
| fulfillment-recovery.config.ts line 32 | Renewal interval `>=` lease to `>` lease | Existing recovery | Killed. The test requiring rejection at equality observed successful parsing. The other nine tests passed. | 1 | 63.625 s |
| fulfillment-recovery.config.ts line 7 | `Number.isSafeInteger` to `Number.isInteger` | Existing recovery | Survived all ten tests. The weakened validator accepts millisecond values that cannot be represented exactly. | 0 | 59.186 s |
| Same line and replacement | Same precision mutant | New boundary tests only | Killed. The parser accepted `9007199254740993`, which rounds down by one millisecond. The largest safe duration still passed. | 1 | 32.360 s |

The original suite detected two of three selected faults. The new tests detected the remaining fault on a focused rerun. No selected mutant timed out or produced an invalid run. Both experiment commands exited 0 and the two implementation files retained their original hashes. This experiment does not cover the second retry calculation on the ancillary failure path, real supplier or payment requests, or database integration.

The earlier direct API command refused a pre-existing development lock. The experiment used its own checkout and lock. The first sandbox attempt could not create dependency junctions. Neither setup failure counted as a mutant. The local evidence folders under the session's `mutation` directory are `fulfillment-bDePap` for the original suite and `fulfillment-UubChy` for the new focused suite. The original run predated the new test file. Use `--original-suite` now to select that same suite.

## SHA-256 fingerprints

| Input | SHA-256 |
| --- | --- |
| payment-fulfillment.saga.ts | `14dacba76a1118c217f3393e5fa64defe485d2930f45d76804e36811eeb32af0` |
| payment-fulfillment.saga.spec.ts | `6e0ca2cbe126e55542bdff6f3898340d51ccad4e7b0bd34f93eae9b8130f7047` |
| fulfillment-recovery.config.ts | `e81148d222ee10aa86ff23165593fff17e9679c8d9736b5428b870c15da2dc7d` |
| fulfillment-recovery.config.spec.ts | `b80376c05e3221d5a2f4e5936259e21f4489a4b91e3cd2c64987ea39dbcf28b0` |
| fulfillment-recovery.boundary.spec.ts | `b9b1d991e5ba3d0c1ba0cc503aa4543bf31c864727d282a8986a8a6508acfd58` |
| jest-unit.json | `1f8c49a0d83e2dcba1fa6147b632ffdd0bf5d55a722444ea6ac7b2545c6374d8` |
| Experiment tsconfig.json | `c85671cfbe86caddfb3877700dd134a6d83048cbb3db1ecaaa75a09179ecb0ae` |
| run-api-task.mjs | `3ad067e03b62b47b9079a0602bb2a3de7121d93cbfb6f4124c62b1668a73725c` |
