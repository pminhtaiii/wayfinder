# Agent libraries

[Library guide](library-docs.md) · [Context index](README.md)

## LangChain.js + Mimo

### Agent Setup

```typescript
// src/agents/flight-match/flight-match.agent.ts
import { ChatOpenAI } from '@langchain/openai';
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class FlightMatchAgent {
  private readonly logger = new Logger(FlightMatchAgent.name);
  private readonly model: ChatOpenAI;

  constructor() {
    this.model = new ChatOpenAI({
      modelName: 'mimo',
      openAIApiKey: process.env.MIMO_API_KEY!,
      configuration: {
        baseURL: process.env.MIMO_API_URL!,
      },
      temperature: 0.3,
    });
  }

  async scoreFlights(
    flights: FlightOffer[],
    preferences: TravelerPreferences,
    traceId: string,
  ): Promise<{ success: boolean; scores?: FlightScore[]; error?: string }> {
    try {
      // LangChain agent chain with tool calling
      // Tool calls go through agent-gateway — no direct DB access
      return { success: true, scores };
    } catch (error) {
      this.logger.error(`[scoreFlights] traceId=${traceId}`, error);
      return { success: false, error: String(error) };
    }
  }
}
```

### Tool Calling Pattern

```typescript
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

const userPrefsTool = tool(
  async ({ userId }) => {
    // Goes through agent-gateway — PII stripped before reaching agent
    return agentGateway.getUserPreferences(userId);
  },
  {
    name: 'get_user_preferences',
    description: 'Get traveler preferences for flight matching',
    schema: z.object({ userId: z.string() }),
  },
);
```

**Rules:**

- Use `ChatOpenAI` with custom `baseURL` pointing to Mimo's OpenAI-compatible endpoint
- AI agents are NestJS injectable services — follow the same module pattern
- Every agent function returns `{ success: boolean, error?: string }`
- Every agent function has try/catch — never let one failure crash the run
- Agent functions NEVER access Prisma directly — all data access goes through agent-gateway
- Agent functions NEVER import from frontend code
- Errors logged with trace ID before returning
- LangSmith records full traces for every agent run

**Temperature settings:**

- `0.3` — flight matching, scoring, extraction (deterministic results)
- `0.7` — conversational responses, trip suggestions (natural variation)

---

## LangSmith

### Tracing Setup

```typescript
// src/agents/agent.module.ts
import { Client } from 'langsmith';

export const langsmithClient = new Client({
  apiUrl: 'https://api.smith.langchain.com',
  apiKey: process.env.LANGSMITH_API_KEY!,
});
```

**Rules:**

- Every agent run is traced — tool calls, inputs, outputs, latency
- Trace ID propagated through all agent functions for correlation
- Traces used for debugging agent behavior, not for production monitoring dashboards
- Never log PII or payment data in traces — use `user_id` references only

---

## Python Redis (redis.asyncio)

### Client Lifecycle

- Create one `redis.asyncio.Redis` pooled client during FastAPI lifespan and close it on shutdown.
- Redis is the agent control plane, not conversation storage.
- Redis unavailability fails closed before inference. Health reports Redis separately.

### Allowed Data

- No message text, prompt, booking passenger data, token, or payment data is stored in Redis.
- Only counters, locks, and explicitly PII-free Trusted Search Snapshots are permitted.

### Approved Use Cases

1. **Budget/Quota Admission**:
   - Keys: `chat:budget:{userId}:{YYYY-MM-DD}` and `chat:burst:{userId}:{window}`
   - One versioned Lua admission script increments both only when both admit, uses next-UTC-boundary expiry, and never charges denied attempts.
2. **Session Fencing**:
   - Key: `chat:session-lock:{userId}:{sessionId}`
   - Token-owned lease plus monotonic fencing token. Refresh loss cancels work and NestJS durable writes reject stale fencing owners.
3. **Trusted Search Snapshot**:
   - Key: `chat:snapshot:{userId}:{sessionId}`
   - Versioned PII-free snapshot with TTL no longer than offer freshness.

---

## Python LangGraph

### Graph Architecture

- The compiled LangGraph remains a single graph containing all agent nodes, but without an interrupt-capable checkpointer (no `MemorySaver`).
- One graph execution per turn. Durable context is restored at entry from NestJS (decrypted summary/messages) and Redis (snapshot).
- After execution, the encrypted completed turn is persisted via the service-authenticated gateway.
- LangGraph is a direct dependency, not just transitive through LangChain.

### Routing and Agents

- **Stateless Router**: Uses strict Pydantic structured output. No tools, never writes conversational text. A deterministic route function applies configured thresholds.
- **Explicit Registries**: Tool inventories are constructed per agent, not filtered at runtime.
  - _General_: no tools
  - _Travel_: `search_flights`, `get_user_preferences`, `list_user_booking_summaries`, `get_booking_detail`, `check_booking_readiness`
  - _Checkout_: `signal_checkout_intent` (state-only, no I/O)

### Deterministic Nodes

- Graph nodes that interact with token issuance or intent lifecycle are deterministic application I/O and must never be exposed as LLM tools.
- Validation and handoff creation happen in strict graph nodes, never directly in LLM responses.

---

## Pydantic v2 (Agent Wire Models & State Snapshots)

### Configuration and Strictness (`extra="forbid"`)

Pydantic v2 models define wire contracts and state persistence schemas for the Python Agent service (`apps/agent`). To prevent field smuggling, parameter injection, and schema drift, all wire and domain models MUST configure `ConfigDict(extra="forbid")`:

```python
from pydantic import BaseModel, ConfigDict, Field
from typing import Literal, Optional, Dict, Any, List

# Wire Event Payload
class ActionHandoffPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = 1
    action: str = "begin_checkout"
    handoffToken: str
    expiresAt: str
    display: Dict[str, Any]

# Tagged Wire Event Model
class ActionHandoffEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event: Literal["ACTION_HANDOFF"] = "ACTION_HANDOFF"
    data: ActionHandoffPayload

# Domain Snapshot State Model
class TrustedSearchSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")

    snapshotVersion: int = Field(gt=0)
    selectionAttestation: str
    offers: List[SafeFlightResult]
    createdAt: datetime
    expiresAt: datetime
```

### Discriminated Union Parsing & Serialization

Authoritative SSE event streams use tagged discriminated unions for safe polymorphic serialization:

```python
from pydantic import TypeAdapter
from typing import Annotated, Union

ChatTurnEvent = Annotated[
    Union[
        TokenEvent,
        ToolCallEvent,
        ToolResultEvent,
        FlightResultsEvent,
        ActionHandoffEvent,
        ActionRequiredEvent,
        DoneEvent,
        ErrorEvent,
    ],
    Field(discriminator="event"),
]

# Parsing untrusted wire event data
adapter = TypeAdapter(ChatTurnEvent)
event_instance = adapter.validate_python(raw_event_dict)

# Strict JSON serialization for SSE
sse_data = event_instance.model_dump_json(exclude_none=True)
```

**Rules:**

- Every payload model, envelope model, and snapshot domain model MUST specify `model_config = ConfigDict(extra="forbid")`.
- Passing unrecognized keys throws `pydantic.ValidationError` immediately (fail-closed).
- Never use `extra="allow"` or `extra="ignore"` on agent wire protocols.
- Use `TypeAdapter(ChatTurnEvent)` for safe polymorphic parsing of union types.
- Datetime fields in domain models must be timezone-aware UTC (`datetime.now(timezone.utc)`).
