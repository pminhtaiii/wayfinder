# Web standards

[Shared code standards](code-standards.md) · [Context index](README.md)

## Next.js Frontend Conventions

- App Router only — no Pages Router
- All components are Server Components by default
- Only add `"use client"` when the component requires:
  - useState or useReducer
  - useEffect
  - Browser APIs
  - Event listeners
  - Third party client-only libraries
- Never add `"use client"` to layout files unless absolutely required
- **Next.js is the frontend only** — all API calls go to the NestJS backend, not `app/api/` route handlers (with strict Decision 6 exceptions below)
- Minimal `app/api/` usage — only for NextAuth.js auth routes, Stripe webhook receivers, and thin same-origin booking management route handlers
- **Feature 017 handoff exception** — `CheckoutHandoffCard` may POST its in-memory credential only to same-origin `/checkout/handoff`; native hidden form fields are forbidden because they expose the credential in the DOM, and no response data fetching or business logic belongs in the Client Component
- **Feature 020 upstream health probe exception** — `GET /health/upstream` (`apps/web/app/health/upstream/route.ts`) is a minimal server-side Route Handler used by whole-stack orchestrators and CI readiness probes to verify Next.js $\to$ NestJS backend reachability (`/api/health/ping`) via private `API_URL` without coupling user availability to health probing or exposing backend URLs to client browsers
- Never put business logic in the Next.js layer — it belongs in NestJS services

### Decision 6 Exception: Thin Same-Origin Route Handlers

Client Components require interactive polling (cancellation recovery status, disruption alerts) and transactional commands (cancellation quote review, booking cancellation, disruption acknowledge/accept) without exposing backend transport topology or credentials to the browser:

- **7 Thin Route Handlers (`app/api/booking-management/`)**:
  - `GET /api/booking-management/bookings/[bookingId]` (interactive detail polling)
  - `POST /api/booking-management/bookings/[bookingId]/cancellation-quote` (request quote)
  - `GET /api/booking-management/bookings/[bookingId]/cancellation-status` (cancellation status polling)
  - `POST /api/booking-management/bookings/[bookingId]/cancel` (confirm cancellation)
  - `POST /api/booking-management/bookings/[bookingId]/disruptions/acknowledge` (acknowledge disruption)
  - `POST /api/booking-management/bookings/[bookingId]/disruptions/accept` (accept disruption change)
  - `GET /api/booking-management/bookings/[bookingId]/revisions` (itinerary revision history)
- **Strict Implementation Rules**:
  - Must declare `export const dynamic = 'force-dynamic'`.
  - Must return `headers: { 'Cache-Control': 'private, no-store' }` on all responses.
  - Zero business logic, zero direct database access, and zero supplier API calls.
  - Must delegate 100% of execution to server domain module `apps/web/lib/server/booking-management.ts`.
  - Must map domain outcome failure reasons (`UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `STALE_REVISION`, `INVALID_COMMAND`, `UPSTREAM_UNAVAILABLE`) to standard HTTP status codes (401, 403, 404, 409, 400, 503).

### Zero-Client-Credential Invariant

To ensure client bundle and browser runtime isolation:

- **Strict Invariant**:
  - Client Components (`"use client"`) must NEVER receive JWTs (`accessToken`), `process.env.NEXT_PUBLIC_API_URL`, or backend transport configurations via props, state, contexts, custom hooks, or hidden DOM inputs.
  - `useSession` from `next-auth/react` must NOT be invoked inside Client Components to retrieve tokens or credentials.
  - NextAuth sessions and JWT tokens are acquired strictly on the server (inside Server Components, Server Actions, or server-only modules via `getServerSession`).
  - Server domain modules resolve private `API_URL` (`process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'`) and inject the Bearer token directly into upstream server-to-server HTTP requests.
- **Client Transport Boundary**:
  - Interactive client operations route exclusively through:
    1. Server Actions (e.g. `app/search/actions.ts` for flight search).
    2. Thin same-origin Route Handlers (`/api/booking-management/*` for interactive booking commands and polling).
- **Automated Verification**:
  - Monorepo automated static characterization audits continuously verify 0 occurrences of `useSession`, 0 occurrences of `accessToken`, and 0 occurrences of `NEXT_PUBLIC_API_URL` across all booking management Client Components.

### Operational Route Handler Exception: Upstream Health Probe

`apps/web/app/health/upstream/route.ts` provides an operational health probe for whole-stack orchestrators and CI readiness probes without exposing backend credentials:

- Must declare `export const dynamic = 'force-dynamic'`.
- Must return `headers: { 'Cache-Control': 'private, no-store' }` (or `no-store`) on all responses (200 OK or 503 degraded).
- Executes a bounded server-to-server health ping to NestJS backend `GET /api/health/ping` via private `API_URL` with an `AbortController` timeout of 2000ms.
- Reads private `API_URL` on the server only, strictly preserving the Zero-Client-Credential invariant and keeping health probe availability decoupled from user sessions.

---

## Component Structure

Every React component follows this exact order:

```typescript
'use client'; // only if needed

// 1. External imports
import { useState } from 'react';
import { Button } from '@/components/ui/button';

// 2. Internal imports
import { FlightCard } from '@/components/flights/FlightCard';

// 3. Type definitions
type Props = {
  flightId: string;
  matchScore: number;
};

// 4. Component
export function ComponentName({ flightId, matchScore }: Props) {
  // state
  // derived values
  // handlers
  // return JSX
}
```

- Never use default exports for components — always named exports
- Props type defined directly above the component — not in a separate types file unless shared
- No inline styles — all styling via Tailwind classes

---

## Authentication (NextAuth.js)

- NextAuth.js (Auth.js) with JWT strategy
- v1: email/password only — social login deferred to later milestone
- JWT tokens are stateless — validated independently by both Next.js and NestJS
- NestJS validates JWT on every protected endpoint via `JwtAuthGuard`
- NextAuth route handlers live in `app/api/auth/[...nextauth]/route.ts` — the only `app/api/` route
- Never store session data in the database for v1 — JWT is sufficient
- `NEXTAUTH_SECRET` must be set in environment variables — never hardcode
