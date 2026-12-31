# Architecture

## Status

This document defines the enduring architectural reference for the Flight Booking System. It articulates the authoritative system topology, core architectural principles, subsystem boundaries, data models, and security invariants.

Check [GitHub Issues](https://github.com/pminhtaiii/wayfinder/issues) for delivery progress. Verify runtime claims against the implementation and test evidence.

Historical feature narratives, commit logs, and per-task completion checklists (Features 001–029) are archived in `docs/history/architecture-archive.md`.

---

Read [subsystems and persistence](architecture-subsystems.md) for request paths and storage. For trust, communication and failure handling, see [architecture principles](architecture-principles.md).

## System Topology

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│                                 Client Browser                                    │
│   (React Server Components + Thin Interactive Client Components / Zero Credential)│
└────────────┬─────────────────────────────┬───────────────────────────┬────────────┘
             │ Next.js Server Actions /    │ Same-Origin Route Handler │ SSE Stream
             │ Server Components           │ /api/booking-management/* │ (Port 3002)
             ▼                             ▼                           │
┌────────────────────────────────────────────────────────┐             │
│            Web Frontend — Next.js (Port 3000)          │             │
│  - App Router / React Server Components                │             │
│  - Single-Owner createBackendClient (Server Only)      │             │
│  - NextAuth Session & Private Bearer Token Resolution  │             │
└───────────────────────────┬────────────────────────────┘             │
                            │ Internal Server-to-Server                │
                            │ (Bearer JWT / Private VPC)               │
                            ▼                                          │
┌────────────────────────────────────────────────────────┐             │
│            Backend API — NestJS Monolith (Port 3001)   │             │
│  - Modular Monolith Architecture (Strict DAG)          │             │
│  - Supplier Boundary Narrowing (FLIGHT_SEARCH_PORT)   │             │
│  - DuffelCoreModule (SDK Singleton + Rate Budget)      │             │
│  - SupplierAncillaryModule (Catalog, Repricing, Seats) │             │
│  - AgentGatewayModule (API Key + HMAC Claim Tokens)    │             │
│  - PaymentFulfillmentSaga & Post-Commit Domain Events  │             │
│  - Prisma ORM & Transactional Integrity                │             │
└──────────────┬───────────────────┬───────────────────┬─┘             │
               │                   │                   │               │
      SQL / Tx │          Lua /    │ Capability Calls  │ HMAC Claims   │
               │          Cache    │ (Service Key)     │               │
               ▼                   ▼                   ▼               ▼
┌──────────────────┐    ┌─────────────────┐    ┌───────────────────────────────┐
│    PostgreSQL    │    │      Redis      │    │    Python Agent (Port 3002)   │
│  (Port 5432)     │    │  (Port 6379)    │    │  - FastAPI + LangGraph        │
│                  │    │                 │    │  - 4-Stage Admission Pipeline │
│ - Users / Auth   │    │ - Search Hashes │    │  - Pure Pydantic Events       │
│ - Bookings / PNR │    │ - Rate Budgets  │    │  - GraphEventInterpreter      │
│ - Flight Offers  │    │ - Seat Maps     │    │  - ToolResultResolver         │
│ - Payment Ledger │    │ - Session Locks │    │  - SSE Transport Formatter    │
│ - Revisions      │    │ - Turn Quotas   │    └───────────────┬───────────────┘
│ - Audit Logs     │    └─────────────────┘                    │
└──────────────────┘                                           │
         ▲                                                     │
         │ Upstream Fulfillment / Status                       │
         ├─────────────────────────────────┐                   │
         ▼                                 ▼                   ▼
┌─────────────────┐             ┌─────────────────┐  ┌──────────────────┐
│   Duffel API    │             │   Stripe API    │  │ Mimo / OpenAI API│
│ (Restricted     │             │ (Payment Intent │  │ (LLM Inference   │
│  Ports Only)    │             │  & Webhooks)    │  │  Reasoning Engine│
└─────────────────┘             └─────────────────┘  └──────────────────┘
```

The system strictly decouples conversational reasoning from transactional authority. Browser clients never communicate directly with backend supplier APIs or Python services for transactional mutations. All transactional workflows terminate at the NestJS backend monolith.

---

## Stack

| Layer                  | Technology           | Version / Tooling                     | Architectural Role                                                       |
| ---------------------- | -------------------- | ------------------------------------- | ------------------------------------------------------------------------ |
| **Runtime & Language** | TypeScript / Node.js | TypeScript 5.4+, Node.js 20+ LTS      | Strict typing monorepo core (`@shared/types`, API, Web)                  |
| **Agent Runtime**      | Python               | Python 3.12+, uv package manager      | High-performance AI service runtime (`apps/agent`)                       |
| **Web Tier**           | Next.js              | Next.js 14 (App Router)               | Server-first rendering, thin client components, zero-credential boundary |
| **Backend API**        | NestJS               | NestJS 10, Express, class-validator   | Modular monolith, domain boundary enforcement, saga orchestration        |
| **AI Agent Service**   | FastAPI / LangGraph  | FastAPI, LangGraph v2, Pydantic v2    | Conversational workflow graph, streaming SSE event translation           |
| **Persistence**        | PostgreSQL           | PostgreSQL 16 via Prisma ORM 5.x      | ACID transactional store, optimistic concurrency, relational schema      |
| **Cache & State**      | Redis                | Redis 7 via ioredis & redis-py        | Distributed rate budgeting, session locks, cached catalog snapshots      |
| **Suppliers**          | Duffel API           | `@duffel/api` SDK (narrowed provider) | Upstream flight search, seat maps, baggage, and booking orders           |
| **Payments**           | Stripe               | Stripe Node SDK, Stripe Elements      | PCI-compliant card tokenization, Payment Intents, webhook ingestion      |
| **Shared Contracts**   | Monorepo Shared      | Zod 3.x, npm workspaces / pnpm        | Single source of truth for DTO schemas, domain models, constants         |

---

## Project Structure

```text
c:/Booking Systems/
├── apps/
│   ├── api/                                # NestJS Monolithic Backend (Port 3001)
│   │   ├── prisma/
│   │   │   ├── schema.prisma               # Authoritative PostgreSQL relational schema
│   │   │   └── migrations/                 # Version-controlled DB migrations
│   │   └── src/
│   │       ├── agent-gateway/              # Hardened capability endpoints for AI agent
│   │       ├── ancillaries/                # Domain ancillary catalog & validation
│   │       ├── auth/                       # JWT authentication, guards & strategies
│   │       ├── booking-intent/             # Initial offer locks & pricing holds
│   │       ├── booking-lifecycle/          # State machines, transitions & recovery
│   │       ├── booking-management/         # User booking operations & cancellation
│   │       ├── booking-projection/         # Event-driven async read-model projections
│   │       ├── cache/                      # Redis client, Lua scripts & rate budgeting
│   │       ├── cancellation/               # Cancellation quotes, policies & execution
│   │       ├── disruption/                 # Schedule changes, alerts & passenger inbox
│   │       ├── domain-events/              # Post-commit passive event infrastructure
│   │       ├── duffel/                     # Retained Duffel wire compatibility types
│   │       ├── flights/                    # Search orchestration, scoring & rankings
│   │       ├── payment/                    # Payment intents, Stripe webhooks & ledger
│   │       ├── payment-fulfillment/        # PaymentFulfillmentSaga & supplier orders
│   │       ├── supplier/                   # Ports & adapters (search, ancillary, order, shared core)
│   │       └── main.ts                     # NestJS bootstrap, global pipes & filters
│   │
│   ├── agent/                              # Python Conversational Agent (Port 3002)
│   │   ├── src/agent/
│   │   │   ├── admission/                  # 4-stage sequential admission pipeline
│   │   │   ├── chat_turn/                  # Pure Pydantic events, interpreter & resolver
│   │   │   ├── graph/                      # LangGraph v2 workflow definitions
│   │   │   ├── guardrails/                 # Prompt injection scans & input safety
│   │   │   ├── memory/                     # Conversation history & thread state
│   │   │   ├── streaming/                  # SSE wire formatting (format_sse)
│   │   │   ├── tools/                      # Agent tool definitions (gateway callers)
│   │   │   └── main.py                     # FastAPI application & lifespan management
│   │   └── tests/                          # Pytest suite & synthetic graph fixtures
│   │
│   └── web/                                # Next.js Web Frontend (Port 3000)
│       ├── app/
│       │   ├── (auth)/                     # Login, signup & profile routes
│       │   ├── api/booking-management/     # Thin same-origin route handlers
│       │   ├── bookings/                   # Booking management & revision history UI
│       │   ├── search/                     # Flight search controls & results views
│       │   └── layout.tsx                  # Root shell & navigation
│       ├── components/                     # React Server Components & UI primitives
│       └── lib/server/
│           ├── backend-client.ts           # Single-owner resilient HTTP client
│           └── booking-management.ts       # Server domain dispatcher for route handlers
│
├── packages/
│   └── shared/                             # Cross-package shared types and constants
│       ├── src/
│       │   ├── constants/                  # Match thresholds, timeouts, cache keys
│       │   ├── schemas/                    # Zod validation schemas
│       │   └── types/                      # Domain interfaces, outcomes & DTO contracts
│       └── package.json
│
├── docs/history/                           # Archived milestone logs & historical specs
└── context/                                # Enduring developer & agent context files
```

---

## Historical Reference

This architecture represents the current consolidated state of the Flight Booking System. For chronological development milestones, feature implementation plans, and completed task breakdown logs (Features 001 through 029), refer to:

- **`docs/history/architecture-archive.md`**: Complete historical commit logs and feature specifications.
