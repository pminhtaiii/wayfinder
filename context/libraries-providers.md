# Flight and payment providers

[Library guide](library-docs.md) · [Context index](README.md)

## Amadeus Self-Service API

### Service Setup

```typescript
// src/amadeus/amadeus.service.ts
import Amadeus from 'amadeus';
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class AmadeusService {
  private readonly logger = new Logger(AmadeusService.name);
  private readonly amadeus: Amadeus;

  constructor() {
    this.amadeus = new Amadeus({
      clientId: process.env.AMADEUS_API_KEY!,
      clientSecret: process.env.AMADEUS_API_SECRET!,
    });
  }
}
```

### Flight Search

```typescript
async searchFlights(params: {
  origin: string;
  destination: string;
  departDate: string;
  returnDate?: string;
  adults: number;
}): Promise<FlightOffer[]> {
  const response = await this.amadeus.shopping.flightOffersSearch.get({
    originLocationCode: params.origin,
    destinationLocationCode: params.destination,
    departureDate: params.departDate,
    returnDate: params.returnDate,
    adults: params.adults,
    max: 20,
  });
  return response.data;
}
```

### Price Confirmation

```typescript
async confirmPrice(flightOffer: FlightOffer): Promise<FlightPrice> {
  const response = await this.amadeus.shopping.flightOffers.pricing.post(
    JSON.stringify({ data: { type: 'flight-offers-pricing', flightOffers: [flightOffer] } })
  );
  return response.data;
}
```

### Create Order (PNR)

```typescript
async createOrder(flightOffer: FlightOffer, travelers: Traveler[]): Promise<Order> {
  const response = await this.amadeus.booking.flightOrders.post(
    JSON.stringify({
      data: {
        type: 'flight-order',
        flightOffers: [flightOffer],
        travelers,
      },
    })
  );
  return response.data;
}
```

**Rules:**

- All Amadeus calls go through `AmadeusService` — never call the SDK from controllers directly
- Always check Redis cache before calling search API (TTL 15–30 min)
- Always check API budget counter before calling (monthly limit: 2,000 calls)
- Log every call: endpoint, parameters (no PII), response status, latency
- Store raw API response in DB alongside parsed data
- Free tier is 2,000 calls/month — every call must be budget-aware

---

## Duffel API (@duffel/api)

### Supplier Setup & Provider Override

`DuffelCoreModule` owns the configured SDK singleton. The factory in `apps/api/src/supplier/core/duffel-sdk.provider.ts` validates `DUFFEL_ACCESS_TOKEN` and `DUFFEL_API_URL`, then supplies `DUFFEL_SDK` and `DUFFEL_SDK_CONFIGURATION` to supplier adapters. Capability code uses constructor injection rather than constructing SDK clients in feature services. T042 removed the legacy `DuffelService`/`DuffelModule` monolith. T058 removed global visibility; only supplier capability modules that explicitly import the core can resolve its SDK, configuration, and budget providers. A negative Nest module-composition test verifies unrelated modules cannot resolve `DUFFEL_SDK`.

**Rules:**

- Default endpoint is `https://api.duffel.com` when `DUFFEL_API_URL` is absent or empty.
- Providing `DUFFEL_API_URL` overrides the SDK endpoint by passing `basePath` to `new Duffel({ token, basePath })`.
- The configuration factory validates the token and uses `new URL(rawApiUrl)` with protocols restricted to `http:` or `https:`; invalid configuration fails startup.
- Trailing slashes are normalized cleanly; manual order requests use the injected configuration's `basePath`.
- Fully compatible with `mock-server.mjs` on loopback for zero-dependency CI smoke suites.
- `DuffelRateBudgetService` reserves every actual remote attempt against the atomic daily total; cache hits are free. Supplier adapters own admission and error mapping.
- Domain consumers and orchestrators (`FlightSearchOrchestratorService`, `ChatHandoffService`, `BookingPassengerFinalValidatorService`, `BookingRecoveryService`) never receive or parse raw supplier shapes (`DuffelOffer`, raw order passenger shapes, etc.).
- All expiry, freshness, travel-scope, and passenger-provenance facts are normalized into canonical port structures (`FlightOffer`, `FLIGHT_SEARCH_PORT`). Raw offer-to-booking snapshot conversion is owned strictly by the supplier search boundary.
- Zero type assertions: Never use `as SomeType` or `as any`. Use type narrowing and runtime type guards across all supplier mappings and consumer boundaries.
- Constructor injection: Inject all dependencies (adapters, ports, services) via NestJS constructor injection; never instantiate services with `new`.
- Order capability services remain concrete: cancellation and recovery inject `DuffelOrderAdapter`; recovery also injects `OrderSnapshotNormalizer`. They neither expose SDK payload parsing to feature consumers nor introduce generic cancellation/recovery ports. `SupplierOrderModule` owns these services and `FULFILLMENT_GATEWAY_PORT`; cancellation, booking recovery, disruption sync, and payment fulfillment import its exports (T038–T039).
- Cancellation replay succeeds only after explicit cancelled-order evidence. Unconfirmed or failed reconciliation retains failure; typed budget denial starts no reconciliation. Remote recovery preserves partial snapshot defaults and uses one complete-order retrieval before local normalization. `DuffelRecoveryService.mapOrderToSnapshots` reuses that normalizer for already-persisted order evidence without issuing another remote request.
- `AppModule` imports the supplier capability modules directly; there is no `DuffelModule` runtime bridge.

---

## Stripe

### Service Setup & Provider Override

```typescript
// src/common/stripe.service.ts
import Stripe from 'stripe';
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class StripeService {
  private readonly stripe: Stripe;
  private readonly logger = new Logger(StripeService.name);

  constructor() {
    const apiKey = process.env.STRIPE_SECRET_KEY;
    if (!apiKey) {
      this.logger.error('STRIPE_SECRET_KEY environment variable is not defined');
      throw new Error('STRIPE_SECRET_KEY is missing');
    }

    const rawUrl = process.env.STRIPE_API_URL;
    if (rawUrl && rawUrl.trim() !== '') {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        this.logger.error('Invalid STRIPE_API_URL provided');
        throw new Error('Invalid STRIPE_API_URL');
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        this.logger.error(`Unsupported STRIPE_API_URL protocol: ${parsed.protocol}`);
        throw new Error(`Unsupported STRIPE_API_URL protocol: ${parsed.protocol}`);
      }

      const stripeConfig: Stripe.StripeConfig = {
        apiVersion: '2026-05-27.dahlia' as Stripe.StripeConfig['apiVersion'],
        protocol: parsed.protocol.replace(':', '') as 'http' | 'https',
        host: parsed.hostname,
      };

      if (parsed.port && parsed.port.trim() !== '') {
        stripeConfig.port = Number(parsed.port);
      }

      this.stripe = new Stripe(apiKey, stripeConfig);
    } else {
      this.stripe = new Stripe(apiKey, {
        apiVersion: '2026-05-27.dahlia' as Stripe.StripeConfig['apiVersion'],
      });
    }
  }
}
```

### Create Payment Intent

```typescript
async createPaymentIntent(bookingId: string, amountCents: number): Promise<Stripe.PaymentIntent> {
  return this.stripe.paymentIntents.create({
    amount: amountCents,
    currency: 'usd',
    metadata: { bookingId },
  });
}
```

### Webhook Verification

```typescript
// src/payments/payments.controller.ts
@Post('webhook')
async handleWebhook(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') sig: string) {
  const event = this.stripe.webhooks.constructEvent(
    req.rawBody!, sig, process.env.STRIPE_WEBHOOK_SECRET!
  );
  // Handle event.type === 'payment_intent.succeeded' etc.
}
```

**Rules:**

- Use Payment Intents API — card data NEVER touches our server (Stripe Elements handles it)
- Default endpoint is `https://api.stripe.com` when `STRIPE_API_URL` is absent or empty.
- Providing `STRIPE_API_URL` configures `protocol`, `host`, and `port` on `Stripe.StripeConfig` with `apiVersion: '2026-05-27.dahlia'`.
- Fast-fail URL validation throws immediately on malformed URLs or non-`http:`/`https:` protocols during constructor execution.
- Compatible with loopback `mock-server.mjs` serving form-encoded payment intent and capture fixtures.
- Always verify webhook signature before processing.
- Frontend uses `@stripe/react-stripe-js` with `NEXT_PUBLIC_STRIPE_PUBLIC_KEY`.
- Backend uses `STRIPE_SECRET_KEY` — never expose to frontend.
- All payment state changes written to `audit_logs` table.
- Use Stripe test mode for all development — never use live keys locally.
