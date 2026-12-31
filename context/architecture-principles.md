# Architecture principles and failure handling

[Architecture overview](architecture.md)

## Core Architectural Principles

### 1. LLM = Reasoning Component / Runtime = Authority

The Large Language Model is strictly a stateless reasoning component. It possesses zero execution authority and is never treated as a privileged security perimeter.

- All model actions cross deterministic runtime gates: schema validation, capability checks, session-state verification, and policy bounds.
- The model never executes direct SQL queries, mutates database records, or triggers payment rails directly.
- All operations execute through capability endpoints on the NestJS `AgentGatewayModule`, which independently validates identity, user permissions, and idempotency.

```text
Model Tool Request ──► Schema Validation ──► Capability Check ──► Policy Evaluation ──► Execution ──► Sanitization ──► Client
```

### 2. Zero-Client-Credential Boundary

Browser runtimes and client-side JavaScript bundles must never hold or observe supplier credentials, private service keys, backend bearer JWTs, or private network URLs.

- Next.js Client Components (`"use client"`) never receive `accessToken`, `API_URL`, or secret environment variables via props, hooks, or hidden DOM inputs.
- Authentication tokens are resolved exclusively on the server (via Server Components, Server Actions, or server-only modules via `getServerSession`).
- Interactive client actions route through Server Actions or thin same-origin route handlers (`/api/booking-management/*`) delegating to server domain modules.

### 3. Ports & Adapters / Supplier Boundary Narrowing

The core flight domain remains strictly vendor-blind. External travel suppliers (e.g., Duffel) are strictly encapsulated behind narrow, intention-revealing ports:

- `SupplierSearchModule` exports solely the `FLIGHT_SEARCH_PORT` injection token (`FlightSearchPort`). Domain consumers (`FlightsService`, `FlightSearchOrchestratorService`, `BookingIntentService`, `BookingReadinessService`, `BookingPassengerFinalValidatorService`, `ChatHandoffService`) consume strictly canonical `FlightOffer` objects and normalized travel scope, completion, expiry, and passenger provenance facts (T059, T060, T063). Live domain raw-offer parsing is retired; `FlightSearchOrchestratorService` accepts and returns only canonical offers (T064).
- Raw offer-to-booking snapshot conversion is relocated to the supplier search boundary (`FlightOfferNormalizer`), passing normalized snapshots into lifecycle creation so that `BookingStateModule` depends solely on Prisma and DomainEvents without vendor-specific payload interpretations (T061).
- `SupplierAncillaryModule` encapsulates supplier-specific catalog ingestion, seat map availability, and repricing behind `DuffelAncillaryService`.
- Order calls flow through the existing `FULFILLMENT_GATEWAY_PORT` binding. `DuffelOrderAdapter` handles metered manual order POST, quote, confirmation, cancellation, and retrieval using shared core configuration. `SupplierOrderModule` owns the order services and fulfillment binding; T042 removed the legacy `DuffelService`/`DuffelModule` monolith and rewired search to its injected SDK. Cancellation outcomes and passenger enrichment are normalized strictly within `SupplierOrderModule` (`OrderSnapshotNormalizer`), removing all supplier-shape interpretations from `BookingRecoveryService` (T062).
- Internal cancellation quote ID parsing and serialization helpers and types use Supplier vocabulary (`ParsedSupplierCancellationQuoteId`, `parseSupplierCancellationQuoteId`, `serializeSupplierCancellationQuoteId`), while preserving explicit wire DTO aliases (`ParsedDuffelCancellationQuoteId`, `duffelCancellationQuoteId`) for client compatibility (T065).
- `DuffelCoreModule` owns the `@duffel/api` SDK singleton (`DUFFEL_SDK`), validated configuration, and shared budget. Search, ancillary, and order capability modules explicitly import it; it is not global. The core module test verifies an unrelated module cannot resolve `DUFFEL_SDK`. Domain modules must not consume raw supplier types or SDK instances.

```text
Domain Consumer (FlightsService / BookingIntentService)
      │
      ▼  (Normalized FlightOffer)
FLIGHT_SEARCH_PORT (Interface Token)
      │
      ▼
DuffelSearchService (Criteria Normalization & Cache Hit Check)
      │
      ├──► Cache Hit: Returns cached FlightOffer (0 budget reservations, 0 SDK calls)
      │
      └──► Cache Miss: DuffelSearchAdapter
                │
                ├──► DuffelRateBudgetService (Atomic Redis check-and-increment)
                │
                └──► Duffel SDK Singleton (DUFFEL_SDK) ──► Upstream Duffel API
```

### 4. Fail-Closed Security & Atomic Daily Rate Budgets

Supplier rate limiting enforces financial and operational protection against downstream quota depletion:

- Redis Lua scripts evaluate primary daily counter (`budget:duffel:daily:YYYY-MM-DD`) and optional caller sub-allocation counters (`budget:duffel:caller:{user|agent}:YYYY-MM-DD`) in a single atomic round-trip.
- Key initialization atomically attaches an expiration TTL set to the next UTC midnight (`00:00:00Z`).
- Attempted-call semantics: Budget permits are reserved prior to dispatching upstream supplier calls. Zero refund or decrement methods exist.
- Fail-closed behavior: Any budget denial or Redis operational failure immediately yields HTTP 429 (`RATE_LIMIT_EXCEEDED` or `BUDGET_UNAVAILABLE`) with 0 upstream supplier calls.

```text
Caller Request
      │
      ▼
Check & Increment (Redis Lua Script)
      │
      ├──► Both limits within budget ──► Allow (1 attempt reserved) ──► Invoke Duffel SDK
      │
      ├──► Counter exceeds budget   ──► Reject (0 SDK calls) ───────► HTTP 429 BUDGET_UNAVAILABLE
      │
      └──► Redis Error / Timeout    ──► Fail-Closed In-Memory Guard  ► HTTP 429 BUDGET_UNAVAILABLE
```

### 5. Idempotent & Atomic Booking Fulfillment

Flight ticket purchase requires multi-party state convergence across local databases, Stripe, and airline suppliers:

- Two-phase booking flow: Hold/Intent Creation ──► Stripe Payment Authorization ──► Supplier Order Creation ──► Atomic Finalization.
- Orchestrated by `PaymentFulfillmentSaga` using bounded semaphore permits (Stripe: 20 active / 100 queued; Duffel: 10 active / 100 queued; 5,000 ms deadline) and idempotency locks. Transactions are never held open across external HTTP calls.
- Atomic state transitions: Updates increment `Booking.version` optimistically. Domain events (`booking.confirmed`, `booking.cancelled`) dispatch strictly post-commit via `EventEmitterModule`.
- Eventual consistency: Background projection workers synchronize read models (`BookingAgentProjection`) without blocking critical write paths.

```text
Client Confirm ──► PaymentFulfillmentSaga ──► Stripe Adapter (Charge) ──► Duffel Fulfillment (Order)
                          │                                                        │
                          ▼                                                        ▼
                   Database Commit ◄───────────────────────────────────────────────┘
                   (Booking.version++, Status=CONFIRMED)
                          │
                          ▼ (Post-Commit Dispatch)
                   Domain Events (booking.confirmed) ──► BookingProjectionModule (Async Read-Model)
```

---

## Communication & Security Architecture

### Inter-Service Protocols

- **Web Frontend ──► Backend API**: Authenticated via private Bearer JWTs generated by NextAuth and injected exclusively on the server by `createBackendClient`. Client browser interacts via Server Actions or thin same-origin route handlers.
- **Web Frontend ──► Agent Service**: Direct HTTP/1.1 chunked Server-Sent Events (SSE) streaming conversational tokens and structured tool updates.
- **Agent Service ──► Backend Gateway**: Private server-to-server HTTP channel secured with dual credentials:
  1. `AGENT_SERVICE_API_KEY`: Verifies service-level identity.
  2. HMAC-SHA256 Claim Token (`CLAIM_TOKEN_SECRET`): Time-bounded cryptographic token proving user delegation for the active session, validated by `AgentGatewayGuard`.

### Trust Model

```text
┌──────────────────────────────┐       ┌──────────────────────────────┐       ┌──────────────────────────────┐
│       UNTRUSTED ZONE         │       │     SEMI-TRUSTED ZONE        │       │       TRUSTED ZONE           │
│ - Client Web Browser         │ ───►  │ - LLM Generation Output      │ ───►  │ - NestJS Backend Monolith    │
│ - External User Prompts      │       │ - Agent Tool Call Proposals  │       │ - PostgreSQL Database        │
│ - Raw Supplier Webhook Hooks │       │ - Raw Ingested Supplier JSON │       │ - Redis Cluster              │
└──────────────────────────────┘       └──────────────────────────────┘       └──────────────────────────────┘
```

### Guardrail & Injection Boundary

- **Input Screening**: All incoming user turns are scanned by `InputAdmissionService` using deterministic pattern matchers and safety filters before prompt interpolation.
- **PII Scrubbing**: Centralized sanitization strips credit card numbers (PANs), social security identifiers, and raw authorization secrets before persisting audit logs or transmitting context to LLMs.
- **Tool Argument Gatekeeping**: Tool calls emitted by the reasoning model are strictly validated against Pydantic schemas in `ToolResultResolver` before capability requests are dispatched to the backend gateway.

---

## Failure & Outcome Model

The platform avoids leaking raw runtime exceptions, database error codes, or vendor SDK stack traces to users or clients. All errors are classified into explicit, strongly typed domain outcomes:

| Outcome Code                  | HTTP Status | Trigger Condition                                           | System Behavior                                          |
| ----------------------------- | ----------- | ----------------------------------------------------------- | -------------------------------------------------------- |
| `RATE_LIMIT_EXCEEDED`         | 429         | Per-user request frequency or turn limit exceeded           | Bounded reject with `Retry-After` header                 |
| `BUDGET_UNAVAILABLE`          | 429         | Global or caller daily supplier budget exhausted            | Fails closed; zero upstream supplier calls dispatched    |
| `OFFER_EXPIRED`               | 410 / 409   | Airline fare expired or seat availability lost              | Prompts user to refresh search; invalidates cached hold  |
| `UNAUTHENTICATED`             | 401         | Missing, invalid, or expired JWT or HMAC claim token        | Terminates request; forces re-authentication             |
| `FORBIDDEN`                   | 403         | Attempt to read or modify a resource owned by another user  | Access denied; audit event emitted                       |
| `UPSTREAM_UNAVAILABLE`        | 503         | External supplier (Duffel/Stripe) returned 5xx or timed out | Retries idempotent calls; returns safe degraded response |
| `GUARDRAIL_BLOCKED`           | 400         | Prompt injection or policy violation detected in turn       | Aborts agent turn; returns safe refusal response         |
| `ANCILLARY_CURRENCY_MISMATCH` | 400         | Ancillary service currency does not match base offer        | Rejects selection; requires currency consistency         |
| `STALE_REVISION`              | 409         | Optimistic concurrency conflict on `Booking.version`        | Rejects mutation; prompts client to reload latest state  |

---
