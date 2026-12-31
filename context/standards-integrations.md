# Integration standards

[Shared code standards](code-standards.md) · [Context index](README.md)

## Amadeus API Conventions

Conventions for external Amadeus API integration:

- All Amadeus calls go through a single `AmadeusService` — never call the SDK directly from controllers
- Budget counter check and response caching are enforced here (see [Redis Conventions](standards-backend.md#redis-conventions) for implementation)
- Use the official `amadeus` npm SDK with typed wrappers
- Store the raw API response in the database alongside parsed data
- Log every API call with: endpoint, parameters (no PII), response status, latency

---

## Stripe Payment Conventions

Conventions for Stripe payment processing:

- Use Payment Intents API + Stripe Elements on the frontend
- Backend only sees tokenized Payment Intent IDs — Stripe Elements handles all card input on the client
- Webhook handling: always verify webhook signature before processing
- Payment flow: create intent → frontend confirms → webhook updates booking status
- All payment state changes written to `audit_logs` table
- Use Stripe test mode for all development — never use live keys locally
- Feature 024 confirmation orchestration lives in `PaymentFulfillmentSaga` behind provider-blind ports. `PaymentService` retains payment creation/status behavior; recovery retains direct Stripe/Duffel wrappers.
- `StripePaymentAdapter` and `DuffelFulfillmentAdapter` use per-process bounded admission (Stripe 20 active / 100 queued, Duffel 10 active / 100 queued, 5-second wait deadline by default). Every permit is released in `finally`; admission failure starts no provider call.
- Saga ownership is asserted immediately before each provider operation and by the adapter after admission. Never hold a database transaction while invoking Stripe or Duffel.

---

## Provider Override Safety Rules (Duffel & Stripe)

When configuring loopback provider overrides (`DUFFEL_API_URL`, `STRIPE_API_URL`) for local development, test harnesses, and CI smoke suites:

- **Default Safety Invariant**:
  - Absent or empty environment variables (`DUFFEL_API_URL`, `STRIPE_API_URL`) must strictly preserve production SDK endpoints (`https://api.duffel.com`, `https://api.stripe.com`).
  - Mocks or loopback overrides must NEVER activate by default in production or development without explicit environment variable overrides.
- **Fast-Fail URL Validation**:
  - The Duffel SDK configuration factory and Stripe client setup must validate override URLs before client creation.
  - Non-empty URLs must be syntactically valid via `new URL(url)` and restrict protocols strictly to `http:` or `https:`.
  - Malformed URLs or unsupported protocols (e.g., `ftp:`, `javascript:`, `file:`) must throw an error immediately, failing service startup fast.
  - Trailing slashes must be normalized cleanly before SDK initialization or manual endpoint path concatenation.

---

## AI Agent Code (LangChain.js)

```typescript
// src/agents/flight-match/flight-match.agent.ts

import { Injectable, Logger } from '@nestjs/common';
import { ChatOpenAI } from '@langchain/openai';

@Injectable()
export class FlightMatchAgent {
  private readonly logger = new Logger(FlightMatchAgent.name);

  async scoreFlights(
    flights: FlightOffer[],
    preferences: TravelerPreferences,
    traceId: string,
  ): Promise<{ success: boolean; scores?: FlightScore[]; error?: string }> {
    try {
      // LangChain agent chain with Mimo model
      // Tool calls go through agent-gateway (no direct DB access)
      return { success: true, scores };
    } catch (error) {
      this.logger.error(`[scoreFlights] traceId=${traceId}`, error);
      return { success: false, error: String(error) };
    }
  }
}
```

- AI agents are NestJS injectable services — follow the same module pattern
- Every agent function returns `{ success: boolean, error?: string }`
- Every agent function has a try/catch — never let one failure crash the run
- Errors are always logged with trace ID before returning
- Agent functions NEVER import from frontend code
- Agent functions NEVER access Prisma directly — all data access goes through the agent-gateway (see `context/architecture.md` Invariants)
- LangSmith records full traces for every agent run (tool calls, inputs, outputs, latency)
- Use `ChatOpenAI` with custom `baseURL` pointing to Mimo's OpenAI-compatible endpoint

---

## Match Threshold

The flight match threshold is defined once as a constant. Never hardcode this value anywhere else.

```typescript
// shared/constants.ts
export const MATCH_THRESHOLD = 70;
```

Import and use `MATCH_THRESHOLD` everywhere this value is needed.
