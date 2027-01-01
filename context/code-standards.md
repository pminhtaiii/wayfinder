# Code Standards

Implementation rules and conventions for the entire project. The AI agent must follow these in every session without exception. These rules prevent pattern drift across sessions.

---

Apply the shared rules below and the standards for each area you change.

- [Backend standards](standards-backend.md) — NestJS, Prisma, Redis and health checks
- [Web standards](standards-web.md) — Next.js, component structure and NextAuth.js
- [Integration standards](standards-integrations.md) — Amadeus, Stripe, provider overrides, agent code and match thresholds

## Engineering Mindset

The AI agent on this project operates as a senior engineer. This means:

- **Think before implementing** — understand what is being built and why before writing a single line
- **Scope is sacred** — only build what the current feature requires. Never go beyond scope even if it seems helpful
- **Every feature must be testable** — if it cannot be verified immediately after implementation, it is incomplete
- **Clean over clever** — simple readable code that a junior developer can understand is always preferred over clever abstractions
- **One thing at a time** — complete one feature fully before touching the next
- **Failures are expected** — wrap agent operations in try/catch, log failures, never let one failure crash everything
- **Constitution compliance** — align implementation decisions with `.specify/memory/constitution.md`

---

## Maintaining context

Keep each tracked regular file under `context/` at or below 20,000 bytes. This includes nested files, generated names and test code. Split growing guides by reader task. Keep each rule under one canonical heading, preserve linked headings and update incoming links when moving a section. Add a direct route from the [context index](README.md).

Stage the affected files and run `node scripts/ci/check-context.mjs`. It measures all indexed context blobs, including unchanged files, and checks navigation in the working tree.

---

## TypeScript

- Strict mode enabled in tsconfig.json — no exceptions
- Never use `any` — use `unknown` and narrow the type
- Never use type assertions (`as SomeType`) unless absolutely necessary and commented why
- All function parameters and return types must be explicitly typed
- Use `type` for object shapes and unions — use `interface` only for extendable component props
- All async functions must have proper error handling — never let promises float unhandled
- Use `const` by default — only use `let` when reassignment is necessary
- Shared types between frontend and backend live in a `shared/types/` package — never redefine locally

---

## File and Folder Naming

### NestJS Backend

- Modules: kebab-case — `flights/`, `bookings/`, `payments/`, `agents/`
- Controllers: kebab-case — `flights.controller.ts`
- Services: kebab-case — `flights.service.ts`
- DTOs: kebab-case — `search-flights.dto.ts`, `create-booking.dto.ts`
- Guards: kebab-case — `jwt-auth.guard.ts`
- Interceptors: kebab-case — `logging.interceptor.ts`
- One class per file — never export multiple controllers or services from one file

### Next.js Frontend

- Folders: kebab-case — `flight-search/`, `booking-details/`
- Component files: PascalCase — `StatsBar.tsx`, `FlightCard.tsx`
- Utility files: camelCase — `apiClient.ts`, `formatCurrency.ts`
- Type files: camelCase — `index.ts`
- One component per file — never export multiple components from one file
- Index files only in `components/ui/` — never barrel export from other folders

---

## Error Handling

- Never use empty catch blocks — always log or handle
- NestJS: use the built-in `Logger` service with context prefix: `this.logger.error('[methodName]', error)`
- Frontend: console errors include context prefix: `[component/function name]`
- User-facing errors must be human readable — never expose raw error messages
- Agent errors go to `agent_logs` table — never surface raw agent errors to the UI
- API errors return appropriate HTTP status codes with generic message — never expose internals
- All NestJS exceptions are caught by a global exception filter

---

## Structured Logging

Conventions for structured logging:

```typescript
{
  "timestamp": "2026-06-23T12:00:00.000Z",
  "level": "error",
  "service": "flights",
  "trace_id": "abc-123",
  "correlation_id": "def-456",
  "message": "Amadeus API timeout",
  "metadata": { "endpoint": "/v2/shopping/flight-offers", "latency_ms": 30000 }
}
```

- Logs must use `user_id` references only — never PII or payment card data (constitutional requirement)
- Every cross-service call propagates `trace_id` for distributed tracing
- Use NestJS `Logger` service — never use raw `console.log` in backend code

---

## Audit Logging

All transactional state changes must be recorded in the `audit_logs` table:

- Booking created, confirmed, cancelled
- Payment intent created, succeeded, failed, refunded
- Authentication events (login, logout, password change)
- Amadeus API calls (endpoint, status, budget counter value)

Audit log entries must include: `timestamp`, `user_id`, `action`, `resource_type`, `resource_id`, `metadata`.

---

## Test Harness & Diagnostics Privacy Rules

Whole-stack test harnesses, mock servers, CI orchestrators, and assertion utilities (`tests/smoke/`, `scripts/ci/run-smoke-sanity.mjs`) must adhere to strict negative privacy enforcement:

- **Centralized Redaction (`redactSensitive`)**:
  - All test utilities, assertion failure messages, and HTTP diagnostic logs must route output through centralized `redactSensitive` sanitization.
  - Bearer tokens (`Bearer ...`), JWT credentials, user passwords, customer credit card numbers, HMAC claim secrets, and PII must never appear in test failure outputs, CI console logs, or artifact diagnostics.
- **Mock Server Logging Safety**:
  - `mock-server.mjs` must never log raw request bodies, cardholder data, customer credentials, or authorization headers.
  - Unknown route warnings must sanitize dynamic path segments to prevent token or query parameter leakage.
- **Diagnostics Directory Hygiene**:
  - Test run diagnostics written to `.smoke-diagnostics/<run-id>/` must contain only allowlisted lifecycle events and sanitized process streams.

---

## Environment Variables

All environment variables defined in `.env.local` for development. Never hardcode any key, URL, or secret anywhere in the codebase.

### NestJS Backend

| Variable                | Used In                    |
| ----------------------- | -------------------------- |
| `DATABASE_URL`          | prisma/schema.prisma       |
| `REDIS_URL`             | cache.service.ts           |
| `AMADEUS_API_KEY`       | amadeus.service.ts         |
| `AMADEUS_API_SECRET`    | amadeus.service.ts         |
| `STRIPE_SECRET_KEY`     | payments.service.ts        |
| `STRIPE_WEBHOOK_SECRET` | payments.controller.ts     |
| `MIMO_API_URL`          | agents/ (LangChain config) |
| `MIMO_API_KEY`          | agents/ (LangChain config) |
| `LANGSMITH_API_KEY`     | agents/ (tracing config)   |
| `JWT_SECRET`            | auth.module.ts             |

### AI Agent Service (FastAPI)

| Variable                                | Used In                 |
| --------------------------------------- | ----------------------- |
| `SESSION_LOCK_TTL_MS`                   | agent/config.py (Redis) |
| `SESSION_LOCK_REFRESH_INTERVAL_SECONDS` | agent/config.py (Redis) |
| `AGENT_SERVICE_API_KEY`                 | Gateway protection      |
| `CLAIM_TOKEN_SECRET`                    | User claim verification |

### Next.js Frontend

| Variable                        | Used In            |
| ------------------------------- | ------------------ |
| `NEXT_PUBLIC_API_URL`           | lib/apiClient.ts   |
| `NEXTAUTH_SECRET`               | NextAuth.js config |
| `NEXTAUTH_URL`                  | NextAuth.js config |
| `NEXT_PUBLIC_STRIPE_PUBLIC_KEY` | Stripe Elements    |

`NEXT_PUBLIC_` prefix means the variable is exposed to the browser. Never add `NEXT_PUBLIC_` to secret keys.

---

## Import Aliases

### Next.js Frontend

Always use the `@/` alias — never use relative imports that go up more than one level.

```typescript
// Correct
import { Button } from '@/components/ui/button';
import { MATCH_THRESHOLD } from '@shared/constants';

// Never
import { Button } from '../../../components/ui/button';
```

### NestJS Backend

Use the `@/` or `@src/` path alias configured in tsconfig.json — never use deep relative imports.

```typescript
// Correct
import { PrismaService } from '@/prisma/prisma.service';
import { FlightSearchResult } from '@shared/types';

// Never
import { PrismaService } from '../../../prisma/prisma.service';
```

---

## Comments

- No comments explaining what the code does — code must be self-explanatory
- Comments only for why — explaining a non-obvious decision
- Agent functions may have a brief comment explaining the LangChain tool strategy or Mimo prompt design
- Never leave TODO comments in committed code

---

## Testing

- Test files live next to source files: `flights.service.spec.ts` alongside `flights.service.ts`
- Unit tests for all services and agents — mock external dependencies (Amadeus, Stripe, Mimo)
- Integration tests for controller endpoints — use NestJS testing module with test database
- E2E tests for critical flows: search → book → pay → confirm
- Never test implementation details — test behavior and outcomes
- All tests must pass before merge

---

## Dependencies

Never install a new package without a clear reason. Before installing anything check:

1. Does NestJS already provide this functionality?
2. Does Next.js already provide this functionality?
3. Is there a simpler native solution?

Approved dependencies for this project:

### NestJS Backend

- `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` — NestJS framework
- `@nestjs/config` — Environment variable management
- `@nestjs/schedule` — Task scheduling / cron jobs
- `prisma`, `@prisma/client` — ORM and database client
- `ioredis` — Redis client
- `amadeus` — Amadeus Self-Service API SDK
- `stripe` — Stripe payment processing
- `langchain`, `@langchain/openai`, `@langchain/core` — AI agent framework
- `class-validator`, `class-transformer` — DTO validation
- `passport`, `@nestjs/passport`, `passport-jwt` — Authentication
- `zod` — Schema validation (shared types)

### Next.js Frontend

- `next-auth` — Authentication (NextAuth.js / Auth.js)
- `@stripe/stripe-js`, `@stripe/react-stripe-js` — Stripe Elements
- `zod` — Schema validation
- `lucide-react` — Icons
- `tailwindcss` — Styling
- `shadcn/ui` components — UI primitives

### Shared

- `typescript` — Language
- `zod` — Shared schema validation

Do not install any other packages without updating this list first.
