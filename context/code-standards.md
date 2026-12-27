# Code standards

## Shared rules

- Keep contracts in `packages/shared`. Validate untrusted input before using it. In TypeScript narrow `unknown`, avoid `any` and assertions that bypass checking. Use `as const` for literals. Remove unused imports and variables.
- Keep failures explicit. Catch errors to recover, translate, add context or clean up. Log correlation IDs and outcomes. Exclude credentials, handoff tokens, passenger details, payment data and unredacted payloads from logs, browser traces and test output.
- Use environment configuration for secrets and endpoints. A test override must fail closed outside its controlled environment.

## NestJS

Keep HTTP validation in DTOs and controllers, business rules in capability services and external calls behind exported ports. Use constructor injection. Avoid constructing services directly, cross-module private imports and circular dependencies. Scope reads and writes to the authenticated owner.

Protect state transitions with durable constraints or transactional checks. Verify replay and concurrent attempts. Keep supplier operations separate from database transactions and preserve auditable outcomes.

## Next.js

Default to server components. Use client components for interactions and semantic design tokens for styling. Avoid raw color utilities and hex literals. Server code owns credentials and upstream configuration. Never expose bearer tokens through props, client sessions, URLs or client storage.

Keep same-origin route handlers thin. Enforce origin, session and payload policy before forwarding requests. Limit the health probe to operational status. Preserve cookie scope, expiry and deletion rules.

## Python

Keep wire schemas strict, validate event variants and separate model output from trusted state. Keep deterministic side effects outside model decisions. Handle cancellation and release async resources. Run the [affected checks](testing.md).
