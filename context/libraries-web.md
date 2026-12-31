# Web and shared schemas

[Library guide](library-docs.md) · [Context index](README.md)

## Next.js App Router

### Data Fetching (Server Components)

```typescript
// app/search/page.tsx — Server Component (default)
import { getServerSession } from 'next-auth';

export default async function SearchPage() {
  const session = await getServerSession();
  // Fetch from NestJS backend — not from app/api/
  const results = await fetch(`${process.env.NEXT_API_URL}/flights/recent`, {
    headers: { Authorization: `Bearer ${session?.accessToken}` },
  });
  return <FlightResults data={await results.json()} />;
}
```

### Client Component (when needed)

```typescript
'use client';

import { useState } from 'react';

type Props = {
  flights: Flight[];
};

export function FlightSearchForm({ flights }: Props) {
  // useState, useEffect, event handlers here
}
```

**Rules:**

- App Router only — no Pages Router
- All components are Server Components by default
- Only add `"use client"` when the component requires: useState, useEffect, browser APIs, event listeners, or client-only libraries
- Data fetching happens in Server Components — never fetch in Client Components directly
- Next.js is the frontend only — all API calls go to the NestJS backend, not `app/api/` route handlers
- Minimal `app/api/` usage — only for NextAuth.js auth routes and Stripe webhook receivers
- Never put business logic in the Next.js layer — it belongs in NestJS services

---

## NextAuth.js (Auth.js)

### Route Handler

```typescript
// app/api/auth/[...nextauth]/route.ts
import NextAuth from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';

const handler = NextAuth({
  providers: [
    CredentialsProvider({
      name: 'Email',
      credentials: { email: {}, password: {} },
      async authorize(credentials) {
        // Validate against DB via NestJS auth endpoint
      },
    }),
  ],
  session: { strategy: 'jwt' },
  secret: process.env.NEXTAUTH_SECRET,
});

export { handler as GET, handler as POST };
```

### NestJS JWT Guard

```typescript
// src/auth/guards/jwt-auth.guard.ts
import { Injectable, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}
```

### JWT Strategy (@nestjs/passport)

```typescript
// src/auth/strategies/jwt.strategy.ts
import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.NEXTAUTH_SECRET,
    });
  }

  async validate(payload: { sub: string; email: string }) {
    return { id: payload.sub, email: payload.email };
  }
}
```

**Rules:**

- v1: email/password only — social login deferred
- JWT strategy — stateless, validated independently by Next.js and NestJS
- NextAuth route is the only `app/api/` route in the Next.js app
- NestJS validates JWT on every protected endpoint via `@UseGuards(JwtAuthGuard)`
- `NEXTAUTH_SECRET` must be set in env — never hardcoded
- Never store session data in DB for v1 — JWT is sufficient

---

## Zod (Shared Schema & Type Inference Synchronization)

### Schema Definition & Type Inference Pattern

Shared validation contracts in `packages/shared/src/types/` use Zod as the single source of truth. TypeScript types are always inferred from schemas rather than maintained in parallel:

```typescript
import { z } from 'zod';

// 1. Primitive schemas with explicit constraints
const MoneyAmountSchema = z.string().regex(/^\d+(\.\d{1,2})?$/);
const IsoDateTimeSchema = z.string().datetime({ offset: true });

// 2. Strict object schemas (.strict() forbids unexpected keys)
export const BookingAirlineViewSchema = z
  .object({
    name: z.string().min(1),
    iataCode: z.string().min(1),
    logoUrl: z.string().url().optional(),
  })
  .strict();

export const BookingSegmentViewSchema = z
  .object({
    airline: BookingAirlineViewSchema,
    flightNumber: z.string().min(1),
    departureAirport: BookingAirportViewSchema,
    arrivalAirport: BookingAirportViewSchema,
    departureAt: IsoDateTimeSchema,
    arrivalAt: IsoDateTimeSchema,
    duration: z.string().min(1),
  })
  .strict();

// 3. Inferred TypeScript types derived directly from schemas
export type BookingAirlineView = z.infer<typeof BookingAirlineViewSchema>;
export type BookingSegmentView = z.infer<typeof BookingSegmentViewSchema>;
```

### Discriminated Outcome Patterns

Server-seam operations use generic discriminated outcome schemas to guarantee typed success and failure paths:

```typescript
export const BookingManagementFailureReasonSchema = z.enum([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'STALE_REVISION',
  'INVALID_COMMAND',
  'UPSTREAM_UNAVAILABLE',
]);

export function BookingManagementOutcomeSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      data: dataSchema,
    }),
    z.object({
      ok: z.literal(false),
      reason: BookingManagementFailureReasonSchema,
      message: z.string(),
      retryable: z.boolean(),
    }),
  ]);
}

export type BookingManagementOutcome<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      reason: z.infer<typeof BookingManagementFailureReasonSchema>;
      message: string;
      retryable: boolean;
    };
```

**Rules:**

- All object schemas defining browser or wire views MUST chain `.strict()` to prevent property smuggling or unintended payload forwarding.
- Monetary values MUST be formatted as decimal strings (`/^\d+(\.\d{1,2})?$/`), never JavaScript `number`, to eliminate floating-point precision issues.
- Datetime strings MUST enforce ISO 8601 offset strings via `z.string().datetime({ offset: true })`.
- Types must NEVER be declared as independent interfaces and then separately cast; use `z.infer<typeof Schema>` exclusively.
- Upstream NestJS responses in `apps/web/lib/server/` must be validated with `Schema.safeParse(await response.json())` before returning outcomes.
