# Library Docs

Read the relevant guide before changing how the Flight Booking System uses a library.

## Before Using Any Library

1. Check [AGENTS.md](../AGENTS.md) for skill instructions.
2. Check the [code standards](code-standards.md) for project conventions.
3. Follow the project-specific rules, examples and constraints in the matching guides below.

Skills listed in AGENTS.md take precedence over these library guides. The guides take precedence over code standards, which in turn take precedence over general library knowledge.

- [Backend and storage](libraries-backend.md) — NestJS, events, scheduling, class-validator, Prisma and ioredis
- [Flight and payment providers](libraries-providers.md) — Amadeus, Duffel and Stripe
- [Web and shared schemas](libraries-web.md) — Next.js App Router, NextAuth.js and Zod
- [Agent libraries](libraries-agent.md) — LangChain.js, Mimo, LangSmith, Python Redis, LangGraph and Pydantic
- [Security verification](libraries-security.md) — Security tooling, dependency checks and coverage
