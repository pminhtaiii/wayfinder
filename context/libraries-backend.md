# Backend and storage

[Library guide](library-docs.md) · [Context index](README.md)

## NestJS (Framework Patterns)

### Module Structure

```typescript
// src/flights/flights.module.ts
import { Module } from '@nestjs/common';
import { FlightsController } from './flights.controller';
import { FlightsService } from './flights.service';
import { PrismaModule } from '@/prisma/prisma.module';
import { CacheModule } from '@/cache/cache.module';
import { AmadeusModule } from '@/amadeus/amadeus.module';

@Module({
  imports: [PrismaModule, CacheModule, AmadeusModule],
  controllers: [FlightsController],
  providers: [FlightsService],
  exports: [FlightsService],
})
export class FlightsModule {}
```

### Controller Pattern

```typescript
// src/flights/flights.controller.ts
import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { FlightsService } from './flights.service';
import { SearchFlightsDto } from './dto/search-flights.dto';

@Controller('flights')
@UseGuards(JwtAuthGuard)
export class FlightsController {
  constructor(private readonly flightsService: FlightsService) {}

  @Post('search')
  async search(@Body() dto: SearchFlightsDto) {
    return this.flightsService.searchFlights(dto);
  }
}
```

### Service Pattern

```typescript
// src/flights/flights.service.ts
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class FlightsService {
  private readonly logger = new Logger(FlightsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    private readonly amadeus: AmadeusService,
  ) {}

  async searchFlights(dto: SearchFlightsDto): Promise<FlightSearchResult> {
    try {
      // 1. Check cache
      // 2. Check rate limit / budget
      // 3. Call Amadeus API
      // 4. Cache response
      // 5. Return results
    } catch (error) {
      this.logger.error('[searchFlights]', error);
      throw error;
    }
  }
}
```

**Rules:**

- One module per domain: flights, bookings, payments, auth, agents, notifications
- Module → Controller → Service → Repository pattern
- Controllers handle HTTP concerns only — validation, request parsing, response shaping
- Services contain all business logic — controllers never call external APIs or Prisma directly
- DTOs with `class-validator` decorators for all request/response shapes
- Guards for auth (`@UseGuards(JwtAuthGuard)`) on all protected endpoints
- Injectable services use constructor injection — never `new`
- Every controller method has try/catch — errors caught by global exception filter

---

## @nestjs/event-emitter

### Service Setup & Root Module Registration

```typescript
// src/app.module.ts
import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';

@Module({
  imports: [
    EventEmitterModule.forRoot({
      wildcard: true,
      delimiter: '.',
      maxListeners: 20,
    }),
    // ...
  ],
})
export class AppModule {}
```

### Usage Patterns

```typescript
// Domain Event Envelope
export class BookingConfirmedEvent {
  constructor(
    public readonly bookingId: string,
    public readonly pnr: string,
    public readonly timestamp: string,
  ) {}
}

// Emitting (Post-Commit Only)
@Injectable()
export class BookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async confirmBooking(bookingId: string) {
    // 1. Commit database transaction
    await this.prisma.$transaction([...]);

    // 2. Dispatch domain event post-commit
    this.eventEmitter.emit('booking.confirmed', new BookingConfirmedEvent(bookingId, pnr, new Date().toISOString()));
  }
}

// Listening (Isolated Async Handling)
@Injectable()
export class NotificationListener {
  private readonly logger = new Logger(NotificationListener.name);

  @OnEvent('booking.confirmed')
  async handleBookingConfirmed(event: BookingConfirmedEvent) {
    try {
      // Async side effects (e.g. notifications, indexing)
    } catch (error) {
      // Must catch async exceptions; never fail committed commands or trigger compensations
      this.logger.error(`[handleBookingConfirmed] Failed for ${event.bookingId}`, error);
    }
  }
}
```

**Rules:**

- **Version**: Compatible 2.x range (^2.1.1) for NestJS 10 (@nestjs/core: ^10.0.0) compatibility (must remain <3.0.0 as v3+ requires NestJS 11).
- **Single-Root Registration**: Registered exclusively once in `AppModule` using `EventEmitterModule.forRoot({ wildcard: true, delimiter: '.', maxListeners: 20 })`. Never re-register in feature or submodules.
- **In-Process Delivery**: Non-durable, in-process event delivery. Events do not survive process crashes or restarts.
- **Post-Commit Dispatch Only**: Emit domain events only after database transactions have successfully committed. Never emit inside an uncommitted transaction.
- **Isolated Listener Exceptions**: Listeners must catch their own async exceptions without failing committed commands or triggering compensations.
- **Passive DTO Envelopes**: Event classes must be behavior-free passive DTO envelopes containing typed primitive/readonly attributes.

### Feature 024 Integration Rules

- Keep `@nestjs/event-emitter` on the Nest 10 compatible `^2.1.1` line. The project registers `EventEmitterModule.forRoot({ wildcard: true, delimiter: '.', maxListeners: 20 })` exactly once in `AppModule`.
- `BookingEventPublisherService` owns event-name resolution and calls `EventEmitter2.emitAsync` only after the owning Prisma transaction commits. A `TransactionEventContext` carries the transaction client plus a fresh event array; each retry attempt gets a new context.
- Booking events are passive envelopes containing `bookingId`, `eventId`, `sourceVersion`, and `timestamp`. The projection listener subscribes to `booking.**` so dotted event names are delivered under the configured wildcard delimiter. It must not subscribe to `refund.settled`.
- Listener and dispatch failures are caught, logged with safe context, and measured; they never fail the committed command or trigger financial compensation. Event delivery is in-process and non-durable, so reconciliation repairs missed dispatches.

## @nestjs/schedule

The API uses the installed `@nestjs/schedule` 6.x line with NestJS 10.

**Rules:**

- Register `ScheduleModule.forRoot()` once in `AppModule`; feature modules only provide scheduled services.
- `BookingProjectionReconciliationService` uses `@Cron(CronExpression.EVERY_MINUTE, { name: 'BookingProjectionReconciliationService' })` so operators can inspect or pause/resume it through `SchedulerRegistry`.
- The overlap guard and cursor are process-local. Multiple replicas may scan overlapping IDs; `BookingProjectionRepository.upsertGuarded` makes duplicate work safe through `sourceVersion` fencing and stable `agentReference` preservation. No distributed reconciliation lease is introduced.

---

## class-validator

### DTO Pattern

```typescript
// src/flights/dto/search-flights.dto.ts
import { IsString, IsDateString, IsInt, Min, Max, IsOptional } from 'class-validator';

export class SearchFlightsDto {
  @IsString()
  origin: string;

  @IsString()
  destination: string;

  @IsDateString()
  departDate: string;

  @IsOptional()
  @IsDateString()
  returnDate?: string;

  @IsInt()
  @Min(1)
  @Max(9)
  adults: number;
}
```

### Global Validation Pipe

```typescript
// src/main.ts
import { ValidationPipe } from '@nestjs/common';

app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
);
```

**Rules:**

- Every controller input uses a DTO class with `class-validator` decorators — never validate manually
- `whitelist: true` strips unknown properties — defence against mass assignment
- `forbidNonWhitelisted: true` rejects requests with unexpected fields
- `transform: true` auto-converts query string values to their declared types
- One DTO file per operation: `create-booking.dto.ts`, `search-flights.dto.ts`, etc.

---

## Prisma

### Service Setup (NestJS)

```typescript
// src/prisma/prisma.service.ts
import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
```

### Query Patterns

```typescript
// Read — always scope to user
const bookings = await this.prisma.booking.findMany({
  where: { userId: user.id },
  orderBy: { createdAt: 'desc' },
});

// Insert
const booking = await this.prisma.booking.create({
  data: { userId: user.id, flightId, pnr, status: 'PENDING' },
});

// Transaction — multi-table mutation
await this.prisma.$transaction([
  this.prisma.booking.update({ where: { id: bookingId }, data: { status: 'CONFIRMED' } }),
  this.prisma.payment.create({ data: { bookingId, stripeIntentId, amount, status: 'SUCCEEDED' } }),
  this.prisma.auditLog.create({
    data: { userId, action: 'BOOKING_CONFIRMED', resourceId: bookingId },
  }),
]);
```

**Rules:**

- Schema at `prisma/schema.prisma` — all changes through Prisma migrations, never manual SQL
- Always use `PrismaService` — never import `PrismaClient` directly
- Always scope queries to `userId` on user-owned data
- Use `$transaction` for multi-table mutations (booking + payment + audit log)
- Store raw Amadeus API responses in `jsonb` columns — never lose upstream data
- Migration files are version-controlled and reviewed before merge

---

## Redis (ioredis)

### Cache Service

```typescript
// src/cache/cache.service.ts
import Redis from 'ioredis';
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';

@Injectable()
export class CacheService {
  private readonly logger = new Logger(CacheService.name);
  private readonly redis: Redis;

  constructor() {
    this.redis = new Redis(process.env.REDIS_URL!);
  }

  async getCached<T>(key: string): Promise<T | null> {
    const data = await this.redis.get(key);
    return data ? JSON.parse(data) : null;
  }

  async setCache(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }

  async incrementBudget(key: string): Promise<number> {
    const count = await this.redis.incr(key);
    await this.redis.expireAt(key, this.monthEndUnix());
    return count;
  }

  buildKey(domain: string, action: string, params: object): string {
    const hash = createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 12);
    return `${domain}:${action}:${hash}`;
  }

  private monthEndUnix(): number {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59).getTime();
  }
}
```

**Rules:**

- Use `ioredis` — wrapped in injectable `CacheService`
- Search result cache: TTL 15–30 minutes
- API budget counter: atomic `INCR` with monthly key — alerts at 50%, 75%, 90%
- Cache key pattern: `{domain}:{action}:{sha256_hash}`
- Never cache user PII or payment data in Redis
