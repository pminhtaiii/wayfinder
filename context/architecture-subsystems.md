# Subsystems and persistence

[Architecture overview](architecture.md)

## Core Subsystems

### 1. Backend API (NestJS Monolith)

The backend functions as an anti-cyclic modular monolith where all domain interactions follow strict acyclic dependency graphs (DAG) without circular imports or `forwardRef()` workarounds:

- **`SupplierSearchModule`**: Encapsulates `DuffelSearchService`, `DuffelSearchAdapter`, `FlightOfferNormalizer`, and `FlightOfferCleanupService`. Exports solely `FLIGHT_SEARCH_PORT`. Normalizes supplier offers to RFC 4122 v4 deterministic UUID-identified `FlightOffer` structures, manages daily TTL purges, and normalizes travel scope, completion, expiry, and passenger provenance facts (T059). Relocated raw offer-to-booking snapshot conversion (`mapOfferToBookingSnapshots`) to this boundary so `BookingStateModule` and booking lifecycle depend exclusively on Prisma and DomainEvents (T061).
- **`FlightSearchOrchestratorService`**: Consumes and returns strictly canonical `FlightOffer` objects; the live domain raw-offer parser has been retired, preserving ranking, scoring, top-20 selection, currency, and identity parity through canonical structures (T064).
- **`SupplierAncillaryModule`**: Houses `DuffelAncillaryAdapter`, `AncillaryNormalizer`, and `DuffelAncillaryService`. Retrieves seat maps and ancillary catalogs concurrently after reserving both catalog attempts sequentially, preserving legacy admission behavior under budget denial, with a strict 4,500 ms deadline. Safely translates missing seat maps (`meta.status=404`) into empty maps while preserving baggage, aggregates duplicate seat/baggage quantities, and enforces supplier-authoritative repricing totals.
- **`DuffelCoreModule`**: Hosts the verified `@duffel/api` SDK singleton (`DUFFEL_SDK`), validates URL protocol and environment variables, and provides `DuffelRateBudgetService` for shared quota governance. Only supplier capability modules import it; its providers are not globally visible.
- **Supplier order services (T035–T042, T062, T065)**: `OrderSnapshotNormalizer` owns order-to-flight/passenger snapshot, ordered itinerary mapping, cancellation outcome normalization, and passenger enrichment; legacy snapshot mapping remains compatible without a `DuffelService` runtime dependency. `DuffelCancellationService` constructor-injects the metered `DuffelOrderAdapter`, preserves quote extensions and confirmation/refund status, and reconciles a failed cancellation through an explicitly cancelled order. Budget denial starts no reconciliation; failed or active-order reconciliation preserves the original error. `DuffelRecoveryService` injects the same adapter and normalizer, preserves raw complete-order retrieval and existing cancellation status, and recovers legacy-compatible snapshots with one metered retrieval. Its synchronous `mapOrderToSnapshots` normalizes already-persisted order evidence without another supplier call, removing all supplier-shape interpretations from `BookingRecoveryService` (T062). Cancellation quote ID parse/serialize helpers and types use Supplier vocabulary (`ParsedSupplierCancellationQuoteId`, `parseSupplierCancellationQuoteId`, `serializeSupplierCancellationQuoteId`) with legacy wire aliases preserved (T065). `SupplierOrderModule` owns and exports cancellation, recovery, and `FULFILLMENT_GATEWAY_PORT`; cancellation, booking recovery, disruption sync, and payment fulfillment import that boundary. `AppModule` registers supplier capability modules directly; T042 removed `DuffelModule` and the monolith. The T039 graph E2E exercises real consumers and a safe order/cancellation flow with external SDK/cache/fetch doubles.
- **`AgentGatewayModule` & Chat Handoff**: Decomposed into capability-local submodules (`AttestedFlightSearchModule`, `AgentBookingReadinessModule`, `SafeBookingReadModule`, `TravelerPreferencesModule`). Authenticates agent requests via `AGENT_SERVICE_API_KEY` and short-lived user-bound HMAC claim tokens. Direct database access from agents is strictly prohibited. `ChatHandoffService` consumes normalized freshness and passenger-provenance facts through `FLIGHT_SEARCH_PORT` instead of reading raw supplier expiry or passenger shapes (T063).
- **Booking Intent & Lifecycle Validation**: `BookingPassengerFinalValidatorService` injects `FLIGHT_SEARCH_PORT` and evaluates supplier-normalized travel/expiry facts without raw evidence inspection, preserving decrypt-first ordering and passport/trip-date safeguards (T060). `BookingStateModule` isolates database transitions; `BookingLifecycleModule` manages recovery workflows; `PaymentFulfillmentSaga` drives asynchronous supplier confirmation; `BookingProjectionModule` writes denormalized read-models (`BookingAgentProjection`) asynchronously via `booking.**` domain events. Cancellation requires explicit valid confirmation; pending, negative, invalid, and non-JSON outcomes remain unconfirmed, preserving the processing booking, authorized hold, and order evidence. Recovery accepts nonempty order IDs from top-level or nested order evidence, defers missing or malformed IDs, and returns safely when payment-event lookup fails. It records cancellation only from explicit provider confirmation, never from error text. `RATE_LIMIT_EXCEEDED` and `BUDGET_UNAVAILABLE` use valid positive retry seconds and upstream reset time when available; other failures use a 300-second backoff. Deferral cache-write failures preserve the booking and hold.
- **Domain Events Backbone**: Built on `EventEmitterModule.forRoot()` registered once in `AppModule`. Domain events are passive, behavior-free DTO envelopes containing typed primitives. Dispatched strictly after transaction commit; async listeners catch their own failures without invalidating committed database state.

### 2. Python Agent Service (FastAPI / LangGraph)

The AI agent provides conversational trip planning, preference matching, and guided checkout assistance over real-time SSE streams:

- **Pure Pydantic `ChatTurnEvent`**: Strict discriminated union defining 8 canonical wire events (`token`, `tool_call`, `tool_result`, `flight_results`, `ACTION_HANDOFF`, `ACTION_REQUIRED`, `done`, `error`) completely isolated from transport logic.
- **`GraphEventInterpreter`**: Pure async generator stream translator that converts raw LangGraph v2 streaming events into domain `ChatTurnEvent` items. It is completely tool-name agnostic (zero hardcoded tool name checks) and raises typed `ProjectionBlockedException` fail-closed if unapproved operations occur.
- **`ToolResultResolver`**: Pure domain projection engine transforming validated tool completions and handoff node outputs into strongly typed `ToolResolution` and `HandoffResolution` instances.
- **Ordered Admission Pipeline**: Every chat turn executes through a 4-stage sequential admission sequence before entering graph execution:
  1. `AuthService`: Verifies incoming client request authentication and user identity.
  2. `InputAdmissionService`: Scans user input for prompt injections, jailbreaks, and sensitive data.
  3. `QuotaService`: Reserves daily user turn allocations in Redis.
  4. `TurnSessionCoordinator`: Acquires a distributed Redis session lock (`session:lock:${sessionId}`) with background heartbeat to prevent concurrent race conditions.
- **Streaming Transport**: `format_sse` serializes Pydantic domain events directly into HTTP/1.1 chunked text/event-stream envelopes.

| Wire Event        | Payload Signature                                   | Architectural Role                                         |
| ----------------- | --------------------------------------------------- | ---------------------------------------------------------- |
| `token`           | `{ text: string }`                                  | Incremental LLM token streaming to client                  |
| `tool_call`       | `{ id: string, name: string, input: object }`       | Notification of proposed tool execution                    |
| `tool_result`     | `{ id: string, result: object }`                    | Deterministic outcome of capability call                   |
| `flight_results`  | `{ offers: FlightOffer[] }`                         | Structured flight search payload projection                |
| `ACTION_HANDOFF`  | `{ handoffToken: string, bookingIntentId: string }` | Transition token for authenticated UI checkout             |
| `ACTION_REQUIRED` | `{ action: string, context: object }`               | Client confirmation gate before critical state transitions |
| `done`            | `{ totalTokens?: number }`                          | Normal termination of the conversational turn              |
| `error`           | `{ message: string, code: string }`                 | Fail-closed error delivery without leaking traces          |

### 3. Web Frontend (Next.js)

The frontend operates on Next.js 14 App Router, prioritizing React Server Components and centralizing all server-to-server backend communication:

- **Single-Owner `backend-client.ts` (`createBackendClient`)**: Encapsulates all HTTP operations from Next.js server code to the NestJS backend.
- **Strict GET Retries**: Automatically retries idempotent GET requests up to 3 attempts on transient network failures or gateway errors (502, 503, 504), adhering to upstream `Retry-After` headers on 429 responses. Configured with `ATTEMPT_TIMEOUT_MS = 10_000` and `TOTAL_TIMEOUT_MS = 31_000`.
- **Single-Send Fast-Fail Mutations**: Non-idempotent mutations (POST, PUT, PATCH, DELETE) are executed exactly once. Network drops or server errors fail fast without automatic retry, preventing double-billing or duplicate booking intents.
- **Thin Route Handlers (`app/api/booking-management/*`)**: 7 minimal route handlers (`force-dynamic`, `private, no-store`) delegating 100% of execution to server domain module `booking-management.ts` to shield backend topology from client browsers.
- **Zero Credential / Token Logging**: Centralized redaction (`redactSensitive`) guarantees that bearer tokens, user session secrets, and customer PII are never logged to console streams or diagnostics.
- **Typed Outcome Responses**: All client operations return discriminated `TransportResult<T>` unions (`{ ok: true, data }` or `{ ok: false, kind, ... }`), ensuring components handle failure states exhaustively.

---

## Data & Persistence Topology

### PostgreSQL Entities (Prisma Relational Schema)

- **`User` & `TravelerProfile`**: User identities, authentication records, saved travel preferences (airlines, seating, dietary), and role authorization.
- **`Booking` & `BookingIntent`**: Authoritative booking records containing PNR, booking status (`PENDING`, `CONFIRMED`, `CANCELLED`), flight snapshots, and optimistic concurrency version counters (`Booking.version`).
- **`FlightOffer` & `SearchHistory`**: Normalized flight search options stored with search query hashes, expiration timestamps, and raw JSONB supplier evidence for non-repudiation.
- **`Passenger` & Ancillary Selections**: Passenger identity documents, seat selections (`SeatSelection`), and baggage assignments (`BaggageSelection`).
- **`Payment` & `LedgerEntry`**: Stripe payment intent references, amount, currency, transaction status, refund obligations (`CancellationRefundObligation`), and immutable financial ledger entries.
- **`ItineraryRevision` & `DisruptionAuditEvent`**: Immutable flight schedule modifications, airline notifications, passenger acknowledgment flags, and historical itinerary segments.
- **`BookingAgentProjection`**: Read-optimized denormalized booking representation consumed by the AI agent gateway, hydrated asynchronously via post-commit domain events.
- **`ChatSession`, `ChatMessage` & `ChatHandoff`**: Conversational session history, serialized thread messages, tool invocation logs, and handoff tokens.

### Redis Topology

| Cache Domain / Key Pattern              | TTL Policy                    | Eviction / Invalidation Behavior | Purpose                                                             |
| --------------------------------------- | ----------------------------- | -------------------------------- | ------------------------------------------------------------------- |
| `flight:search:${searchHash}`           | 15–30 minutes                 | Natural TTL expiration           | Caches normalized search results; hits consume 0 supplier budget    |
| `ancillary:catalog:${offerId}`          | 60 seconds                    | Stale if remaining TTL < 3s      | Caches seat maps and ancillary baggage per active flight offer      |
| `budget:duffel:daily:YYYY-MM-DD`        | Next UTC midnight (00:00:00Z) | Daily rollover                   | Global daily rate budget counter (default 1,500 attempts)           |
| `budget:duffel:caller:user:YYYY-MM-DD`  | Next UTC midnight (00:00:00Z) | Daily rollover                   | Caller sub-allocation for direct user interactions (1,000 attempts) |
| `budget:duffel:caller:agent:YYYY-MM-DD` | Next UTC midnight (00:00:00Z) | Daily rollover                   | Caller sub-allocation for AI conversational turns (500 attempts)    |
| `booking:recovery:defer:{bookingId}`    | Until retry time               | Expires by TTL                    | Stores only the next allowed UTC retry timestamp; positive TTL skips the 10-minute sweeper, and a missing key permits a safe retry |
| `session:lock:${sessionId}`             | 30 seconds                    | Heartbeat refreshed during turn  | Distributed lock preventing concurrent conflicting turns            |
| `chat:quota:${userId}:${YYYY-MM-DD}`    | Next UTC midnight (00:00:00Z) | Daily rollover                   | Enforces per-user daily conversational turn limits                  |
| `agent:search:snapshot:${snapshotId}`   | 30 minutes                    | Natural TTL expiration           | Preserves trusted search context for agent tool flight references   |

---
