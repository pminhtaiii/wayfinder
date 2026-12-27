# Request paths

| Service | Entry point | Responsibility |
| --- | --- | --- |
| Next.js · 3000 | [App Router](../apps/web/app/) | Pages, NextAuth session, server actions, same-origin browser routes |
| NestJS · 3001 | [API modules](../apps/api/src/) | Identity, authorization, booking state, supplier and payment adapters |
| FastAPI · 3002 | [Agent](../apps/agent/src/agent/) | Admission, conversation graph, tools, trusted search snapshots and streaming |
| Shared | [Types](../packages/shared/) | Cross-service schemas and contracts |

## Local development

Use `docker compose up -d` for PostgreSQL and Redis. Confirm the database target before migrating or seeding. Build shared types with `pnpm build:shared`, generate Prisma with `pnpm --filter @api/backend prisma:generate`, then use `pnpm dev` for web and API. From `apps/agent` run `uv run uvicorn agent.main:app --port 3002 --app-dir src`. Match JWT, gateway and claim secrets across the services that use them. Keep test storage separate.

## Chat and checkout

Follow `apps/api/src/chat` and `agent-gateway` into Python `admission`, `chat_turn` and `graph`. The gateway authenticates service calls and binds claims to the user. Validate streamed events at the boundary. Chat output cannot establish ownership, identity, price or payment state.

Browser checkout starts at a same-origin handoff. Trace it through `apps/web/app/api`, Nest `chat-handoff`, traveler readiness in `profile` and `booking-intent`. A handoff is scoped to its owner and a single successful consumption. See [origin policy](../docs/adr/0027-handoff-origin-policy.md) and [traveler readiness](../docs/adr/0035-traveler-profile-booking-readiness.md).

## Money and state

Trace `payment`, `payment-fulfillment`, `supplier` and `booking-lifecycle` separately. The Duffel adapter lives in `duffel`. Booking views use projections. Cancellation, refunds and settlement have separate modules. See [payment verification](../docs/adr/0033-payment-verification-architecture.md).

[Prisma](../apps/api/prisma/schema.prisma) defines durable PostgreSQL state. Redis supports temporary state such as caches and agent sessions. A cached result cannot prove payment or supplier fulfillment. See [recovery limits](active-feature.md).
