# Backend standards

[Shared code standards](code-standards.md) · [Context index](README.md)

## NestJS Backend Conventions

- Modular architecture — one module per domain (flights, bookings, payments, auth, agents, notifications)
- Every module follows the pattern: `module → controller → service → repository`
- Controllers handle HTTP concerns only — validation, request parsing, response shaping
- Services contain all business logic — controllers never call external APIs or Prisma directly
- Use DTOs (Data Transfer Objects) with `class-validator` decorators for all request/response shapes
- Use Guards for authentication — `@UseGuards(JwtAuthGuard)` on all protected endpoints
- Use Interceptors for cross-cutting concerns — logging, response transformation
- Use Pipes for input validation — `ValidationPipe` globally registered
- Every controller method has a try/catch — errors are caught by a global exception filter
- Injectable services use constructor injection — never use `new` for service instantiation
- Domain event conventions:
  - Behavior-free passive DTO envelopes containing typed primitive/readonly attributes.
  - Post-commit dispatch only: emit events strictly after database transactions commit; never emit within uncommitted transaction blocks.
  - Single-root `EventEmitterModule` registration: registered once in `AppModule` (`EventEmitterModule.forRoot({ wildcard: true, delimiter: '.', maxListeners: 20 })`), never imported into feature submodules.
  - Async listener isolation: event listeners must catch their own asynchronous exceptions without failing committed commands or triggering compensations.

### Capability-Local Module Conventions & Anti-Cyclic Architecture

To maintain strict boundaries and prevent circular dependencies across domains:

- **Capability-Local Module Isolation**:
  - Decompose large monolithic domains into focused, capability-local submodules (e.g., `AttestedFlightSearchModule`, `AgentBookingReadinessModule`, `SafeBookingReadModule`, `TravelerPreferencesModule` within the Agent Gateway; `BookingLifecycleModule`, `BookingManagementModule`, `CancellationModule` within Booking).
  - Each capability submodule encapsulates its own controllers, services, DTOs, and unit tests with minimal external module imports.
  - Cross-cutting concerns (auth guards, audit logging, crypto) reside in dedicated shared modules (`AgentAuthModule`, `AgentToolAuditModule`, `PrismaModule`, `CacheModule`).

- **Strict Anti-Cyclic Dependency Invariant**:
  - Module import graphs MUST remain strictly acyclic (DAG). Circular module dependencies (`A -> B -> A`) are strictly forbidden.
  - Using `forwardRef()` in production code to patch circular dependencies is prohibited. Cycles must be eliminated by architectural extraction or inversion of control.
  - Strict one-way dependency boundaries:
    - `AppModule` directly imports domain modules `BookingManagementModule` and `CancellationModule` (umbrella `BookingModule` deleted).
    - `CancellationModule` may import `PaymentModule` to trigger refunds through `PaymentRefundService`, while `PaymentModule` does not import `CancellationModule`.
    - `PaymentModule` owns payment CRUD/webhooks/refunds and imports `PaymentFulfillmentModule`, `BookingStateModule`, `RefundModule`, and `RefundSettlementModule`; it does not import `BookingLifecycleModule`.
    - `PaymentFulfillmentModule` may import `BookingLifecycleModule` for provider-blind lifecycle transitions, but NEVER imports `PaymentModule`.
    - `BookingLifecycleModule` owns recovery dependencies and re-exports `BookingStateModule`; `BookingStateModule` alone registers/exports `BookingLifecycleService` and depends only on Prisma plus `DomainEventsModule`.
    - `DisruptionModule` and `RefundSettlementModule` import `BookingStateModule` and `DomainEventsModule`, never `BookingLifecycleModule` or the projection writer.
    - `BookingProjectionModule` imports only Prisma, Cache, and `DomainEventsModule`; core mutation modules do not import it or call projection services directly.
    - `ChatModule` NEVER imports `AgentGatewayModule`.
  - Zero cyclic dependencies between Payment and Booking domains are enforced statically in CI.

- **Event-Driven Booking Projection Rules**:
  - `Booking.version` increments atomically only for committed business-state or itinerary changes. Bookkeeping, rejected transitions, and no-op replays do not increment it or collect events.
  - Caller-owned transaction contexts carry a fresh event collector per transaction attempt. The outer owner publishes only after commit; rollback and discarded retry contexts publish nothing.
  - Domain events are passive booking/refund facts. `BookingProjectionListener` consumes `booking.**`; `refund.settled` remains a financial fact and does not update the booking projection.
  - Projection hydration reads a coherent booking/revision/segment snapshot. Authoritative malformed revisions fail closed without stale `flightSnapshot` fallback.
  - Projection writes use guarded `sourceVersion` upserts and preserve the existing opaque `agentReference`. Reconciliation is database-only, runs once per minute in batches of 100 with at most 5 workers, advances past poison pills, and may overlap across replicas safely.
  - Projection metric labels use bounded values and never include booking IDs, user IDs, passenger data, provider payloads, or payment data. Structured reconciliation logs may include booking IDs for operator triage; they must not include passenger, payment, provider payload, or secret values.

### NestJS Controller Pattern

```typescript
// src/flights/flights.controller.ts

import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { FlightsService } from './flights.service';
import { SearchFlightsDto } from './dto/search-flights.dto';

@Controller('flights')
@UseGuards(JwtAuthGuard)
export class FlightsController {
  constructor(private readonly flightsService: FlightsService) {}

  @Post('search')
  async search(@Body() dto: SearchFlightsDto) {
    return this.flightsService.searchFlights(dto);
  }
}
```

### NestJS Service Pattern

```typescript
// src/flights/flights.service.ts

import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CacheService } from '@/cache/cache.service';
import { AmadeusService } from '@/amadeus/amadeus.service';

@Injectable()
export class FlightsService {
  private readonly logger = new Logger(FlightsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    private readonly amadeus: AmadeusService,
  ) {}

  async searchFlights(dto: SearchFlightsDto): Promise<FlightSearchResult> {
    try {
      // 1. Check cache
      // 2. Check rate limit / budget
      // 3. Call Amadeus API
      // 4. Cache response
      // 5. Return results
    } catch (error) {
      this.logger.error('[searchFlights]', error);
      throw error;
    }
  }
}
```

---

## Prisma Conventions

- Schema file lives at `prisma/schema.prisma` in the backend
- All schema changes go through Prisma migrations — never modify the database manually
- Migration files are version-controlled and reviewed before merge
- Use a `PrismaService` injectable wrapper in NestJS — never import `PrismaClient` directly in services
- Always scope queries to the authenticated user — never query without a user filter on user-owned data
- Use transactions for multi-table mutations (e.g., booking + payment + audit log)
- Store raw Amadeus API responses in `jsonb` columns — never lose upstream data

### Prisma Service Pattern

```typescript
// src/prisma/prisma.service.ts

import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
```

---

## Redis Conventions

Caching and rate limiting conventions:

- Use `ioredis` client — wrapped in an injectable `CacheService`
- Search result caching: TTL of 15–30 minutes
- API budget counter: atomic `INCR` with monthly key — alerts at 50%, 75%, 90% thresholds
- Rate limiting: per-user and global limits enforced before any Amadeus API call
- Cache keys follow the pattern: `{domain}:{action}:{hash}` — e.g., `flights:search:{sha256}`
- Never cache user PII or payment data in Redis

---

## Health Checks

Every deployable service must expose a `/health` endpoint:

- Reports readiness and liveness status
- Includes downstream dependency status: PostgreSQL, Redis, Amadeus API, Stripe
- Returns structured JSON: `{ status: "ok" | "degraded" | "down", dependencies: { ... } }`
