# Integration references

Use the installed dependency version, its available skill and the existing adapter before introducing a new pattern. Check the [stack decision](../docs/adr/0034-tech-stack.md) and package manifests for version context.

| Boundary | Where to look | Constraint |
| --- | --- | --- |
| Prisma | [Schema](../apps/api/prisma/schema.prisma), [migrations](../apps/api/prisma/migrations/) | Regenerate the client after schema changes. Exercise migrations against disposable PostgreSQL. |
| Redis | [API cache](../apps/api/src/cache/), [agent infrastructure](../apps/agent/src/agent/infrastructure/) | Use scoped keys, expiration and isolated test databases. Close clients on shutdown. |
| Duffel | [Supplier ports](../apps/api/src/supplier/), [adapter](../apps/api/src/duffel/) | Preserve provider identity and offer provenance. Use controlled fixtures for tests. |
| Stripe | [Payment](../apps/api/src/payment/), [fulfillment](../apps/api/src/payment-fulfillment/) | Verify webhook authenticity and idempotency. Never handle raw card data in application code. |
| NextAuth | [Web routes](../apps/web/app/api/), [API auth](../apps/api/src/auth/) | Resolve credentials server-side. Check ownership again at the API boundary. |
| LangGraph and Pydantic | [Graph](../apps/agent/src/agent/graph/), [models](../apps/agent/src/agent/models/) | Validate tool inputs and stream events. Keep trusted search snapshots separate from generated text. |
| Zod | [Shared package](../packages/shared/) | Keep runtime parsing and inferred contracts in sync. |

Consult [testing](testing.md) for Playwright, Jest and pytest boundaries.
