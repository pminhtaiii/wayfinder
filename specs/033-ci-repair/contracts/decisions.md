# Decisions

The user approved the five-ticket sequence, local and hosted checks, and date changes in the three API E2E suites and web search characterization. Retain assertions and existing runners. Use only controlled local services. Live bookings and payments are excluded.

Open the replacement against main. Close #391 only once superseded. Leave the replacement open for human review after green CI. This release grants no merge, deployment, issue publication or security waiver authority.

Tickets 01 through 04 have disjoint owners. The coordinator owns workflow YAML, aggregate contract coverage, the ledger, integration and remote verification. Recheck each affected result on the latest commit.

The owner approved the dependency and compatibility port from the earlier successful branch, including required test adaptations. Keep the existing review policy and all assertions. The one-commit size exception covered only the API parity test. No persistent hook changes.
