import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  ForbiddenException,
  GoneException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import {
  PaymentStatus,
  ProviderKind,
  ProviderOperationPurpose,
  ProviderAttemptKind,
  ProviderAttemptStatus,
  ProviderOperationStatus,
  PaymentEventSource,
  ProviderOutcomeClass,
} from '@prisma/client';
import { PaymentService } from './payment.service';
import { AncillaryPaymentValidationService } from './ancillary-payment-validation.service';
import { PAYMENT_GATEWAY_PORT } from '@/payment-fulfillment/ports';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface WorkflowRow {
  id: string;
  bookingIntentId: string;
  ownerToken: string | null;
  fence: bigint;
  leaseExpiresAt: Date | null;
  renewedAt: Date | null;
  actorType: string | null;
  actorId: string | null;
  currentPaymentId: string | null;
  firstUncertainAt: Date | null;
  updatedAt: Date;
}

interface BookingIntentRow {
  id: string;
  userId: string;
  status: string;
  confirmedPrice: number;
  currency: string;
  paymentAttemptCount: number;
  intentExpiresAt?: Date;
  offerExpiresAt?: Date;
}

interface IdempotencyKeyRow {
  id: string;
  key: string;
  customerId: string;
}

interface PaymentRow {
  id: string;
  bookingIntentId: string;
  fulfillmentWorkflowId: string;
  attemptNumber: number;
  idempotencyKeyId: string;
  stripePaymentIntentId: string | null;
  stripeCustomerId: string | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
}

interface OperationRow {
  id: string;
  workflowId: string;
  paymentId: string | null;
  provider: ProviderKind;
  purpose: ProviderOperationPurpose;
  logicalSequence: number;
  status: ProviderOperationStatus;
  providerObjectId: string | null;
}

interface AttemptRow {
  id: string;
  operationId: string;
  kind: ProviderAttemptKind;
  status: ProviderAttemptStatus;
  claimFence: bigint;
  requestFingerprint: string;
  providerRequestId?: string | null;
  providerObjectId?: string | null;
  completedAt?: Date | null;
  normalizedOutcome?: ProviderOutcomeClass | null;
}

interface PaymentEventRow {
  id: bigint;
  paymentId: string;
  eventType: string;
  previousStatus: PaymentStatus;
  newStatus: PaymentStatus;
  amount: number | null;
  source: PaymentEventSource;
  metadata: unknown;
  providerOperationId: string | null;
  providerAttemptId: string | null;
  provider: ProviderKind | null;
  evidenceKind: string | null;
  outcomeClass: string | null;
  bookingIntentMatched: boolean | null;
  offerMatched: boolean | null;
  passengerSetMatched: boolean | null;
  itineraryMatched: boolean | null;
}

interface UserRow {
  id: string;
  email: string;
  stripeCustomerId: string | null;
}

class ExternalPrismaFixture {
  readonly workflows = new Map<string, WorkflowRow>();
  readonly bookingIntents = new Map<string, BookingIntentRow>();
  readonly idempotencyKeys = new Map<string, IdempotencyKeyRow>();
  readonly payments = new Map<string, PaymentRow>();
  readonly operations = new Map<string, OperationRow>();
  readonly attempts = new Map<string, AttemptRow>();
  readonly events: PaymentEventRow[] = [];
  readonly users = new Map<string, UserRow>();
  private eventIdCounter = 0n;
  onRenewClaimQuery?: () => Promise<void> | void;
  renewClaimQueryOverride?: () => Promise<unknown[] | undefined> | unknown[] | undefined;

  expireLease(workflowId: string): void {
    const wf = this.workflows.get(workflowId);
    if (wf) {
      wf.leaseExpiresAt = new Date(Date.now() - 60_000);
    }
  }

  takeoverClaim(workflowId: string): void {
    const wf = this.workflows.get(workflowId);
    if (wf) {
      wf.ownerToken = 'taken-over-' + randomUUID();
      wf.fence = wf.fence + 1n;
      wf.leaseExpiresAt = new Date(Date.now() + 180_000);
    }
  }

  readonly fulfillmentWorkflow = {
    findUnique: jest.fn(async (args: { where: { id?: string; bookingIntentId?: string } }) => {
      if (args.where.id) {
        return this.workflows.get(args.where.id) ?? null;
      }
      if (args.where.bookingIntentId) {
        for (const wf of this.workflows.values()) {
          if (wf.bookingIntentId === args.where.bookingIntentId) {
            return wf;
          }
        }
      }
      return null;
    }),
    create: jest.fn(async (args: { data: { bookingIntentId: string } }) => {
      const id = 'wf-' + randomUUID();
      const row: WorkflowRow = {
        id,
        bookingIntentId: args.data.bookingIntentId,
        ownerToken: null,
        fence: 0n,
        leaseExpiresAt: null,
        renewedAt: null,
        actorType: null,
        actorId: null,
        currentPaymentId: null,
        firstUncertainAt: null,
        updatedAt: new Date(),
      };
      this.workflows.set(id, row);
      return row;
    }),
    update: jest.fn(async (args: { where: { id: string }; data: Partial<WorkflowRow> }) => {
      const wf = this.workflows.get(args.where.id);
      if (!wf) {
        throw new Error('Workflow not found');
      }
      Object.assign(wf, args.data, { updatedAt: new Date() });
      return wf;
    }),
  };

  readonly bookingIntent = {
    findUnique: jest.fn(async (args: { where: { id: string; status?: string; paymentAttemptCount?: number } }) => {
      const intent = this.bookingIntents.get(args.where.id);
      if (args.where.status && intent?.status !== args.where.status) return null;
      if (args.where.paymentAttemptCount !== undefined && intent?.paymentAttemptCount !== args.where.paymentAttemptCount) return null;
      return intent ?? null;
    }),
    update: jest.fn(async (args: { where: { id: string }; data: Partial<BookingIntentRow> }) => {
      const intent = this.bookingIntents.get(args.where.id);
      if (!intent) {
        throw new Error('Booking intent not found');
      }
      Object.assign(intent, args.data);
      return intent;
    }),
  };

  readonly idempotencyKey = {
    findUnique: jest.fn(async (args: { where: { id?: string; key?: string } }) => {
      if (args.where.id) {
        for (const k of this.idempotencyKeys.values()) {
          if (k.id === args.where.id) {
            return k;
          }
        }
      }
      if (args.where.key) {
        for (const k of this.idempotencyKeys.values()) {
          if (k.key === args.where.key) {
            return k;
          }
        }
      }
      return null;
    }),
  };

  readonly payment = {
    findUnique: jest.fn(async (args: { where: { id: string }; include?: { bookingIntent?: boolean } }) => {
      const p = this.payments.get(args.where.id);
      if (!p) {
        return null;
      }
      if (args.include?.bookingIntent) {
        const bi = this.bookingIntents.get(p.bookingIntentId);
        return { ...p, bookingIntent: bi ?? null };
      }
      return p;
    }),
    findFirst: jest.fn(async (args: { where: { idempotencyKeyId?: string; bookingIntentId?: string } }) => {
      for (const p of this.payments.values()) {
        if (args.where.idempotencyKeyId && p.idempotencyKeyId === args.where.idempotencyKeyId) {
          return p;
        }
        if (args.where.bookingIntentId && p.bookingIntentId === args.where.bookingIntentId) {
          return p;
        }
      }
      return null;
    }),
    create: jest.fn(async (args: { data: { bookingIntentId: string; fulfillmentWorkflowId: string; attemptNumber: number; idempotencyKeyId: string; stripePaymentIntentId?: string | null; stripeCustomerId?: string | null; amount: number; currency: string; status?: PaymentStatus } }) => {
      const id = 'pay-' + randomUUID();
      const row: PaymentRow = {
        id,
        bookingIntentId: args.data.bookingIntentId,
        fulfillmentWorkflowId: args.data.fulfillmentWorkflowId,
        attemptNumber: args.data.attemptNumber,
        idempotencyKeyId: args.data.idempotencyKeyId,
        stripePaymentIntentId: args.data.stripePaymentIntentId ?? null,
        stripeCustomerId: args.data.stripeCustomerId ?? null,
        amount: args.data.amount,
        currency: args.data.currency,
        status: args.data.status ?? PaymentStatus.RESERVED,
      };
      this.payments.set(id, row);
      return row;
    }),
    update: jest.fn(async (args: { where: { id: string }; data: Partial<PaymentRow> }) => {
      const p = this.payments.get(args.where.id);
      if (!p) {
        throw new Error('Payment not found');
      }
      Object.assign(p, args.data);
      return p;
    }),
  };

  readonly providerOperation = {
    findUnique: jest.fn(
      async (args: {
        where: {
          id?: string;
          workflowId_provider_purpose_logicalSequence?: {
            workflowId: string;
            provider: ProviderKind;
            purpose: ProviderOperationPurpose;
            logicalSequence: number;
          };
        };
      }) => {
        if (args.where.id) {
          return this.operations.get(args.where.id) ?? null;
        }
        const target = args.where.workflowId_provider_purpose_logicalSequence;
        if (!target) {
          return null;
        }
        for (const op of this.operations.values()) {
          if (
            op.workflowId === target.workflowId &&
            op.provider === target.provider &&
            op.purpose === target.purpose &&
            op.logicalSequence === target.logicalSequence
          ) {
            return op;
          }
        }
        return null;
      },
    ),
    findFirst: jest.fn(async (args: { where: { id: string; workflowId: string } }) => {
      const op = this.operations.get(args.where.id);
      if (op && op.workflowId === args.where.workflowId) {
        return op;
      }
      return null;
    }),
    create: jest.fn(async (args: { data: { workflowId: string; provider: ProviderKind; purpose: ProviderOperationPurpose; logicalSequence: number; paymentId?: string | null; status?: ProviderOperationStatus; providerObjectId?: string | null } }) => {
      const id = 'op-' + randomUUID();
      const row: OperationRow = {
        id,
        workflowId: args.data.workflowId,
        paymentId: args.data.paymentId ?? null,
        provider: args.data.provider,
        purpose: args.data.purpose,
        logicalSequence: args.data.logicalSequence,
        status: args.data.status ?? ProviderOperationStatus.NOT_STARTED,
        providerObjectId: args.data.providerObjectId ?? null,
      };
      this.operations.set(id, row);
      return row;
    }),
    update: jest.fn(async (args: { where: { id: string }; data: Partial<OperationRow> }) => {
      const op = this.operations.get(args.where.id);
      if (!op) {
        throw new Error('Operation not found');
      }
      Object.assign(op, args.data);
      return op;
    }),
  };

  readonly providerAttempt = {
    findFirst: jest.fn(
      async (args: {
        where: { id: string; operation?: { workflowId?: string } };
        include?: { operation?: boolean };
      }) => {
        const att = this.attempts.get(args.where.id);
        if (!att) {
          return null;
        }
        const op = this.operations.get(att.operationId);
        if (args.where.operation?.workflowId && op?.workflowId !== args.where.operation.workflowId) {
          return null;
        }
        if (args.include?.operation) {
          return { ...att, operation: op ?? null };
        }
        return att;
      },
    ),
    findMany: jest.fn(async (args: { where: { operationId: string; status?: ProviderAttemptStatus }; take?: number }) => {
      const results: AttemptRow[] = [];
      for (const att of this.attempts.values()) {
        if (att.operationId === args.where.operationId) {
          if (args.where.status && att.status !== args.where.status) {
            continue;
          }
          results.push(att);
          if (results.length === args.take) break;
        }
      }
      return results;
    }),
    create: jest.fn(async (args: { data: { operationId: string; kind: ProviderAttemptKind; claimFence: bigint; requestFingerprint: string; status?: ProviderAttemptStatus; providerRequestId?: string | null; providerObjectId?: string | null } }) => {
      const id = 'att-' + randomUUID();
      const row: AttemptRow = {
        id,
        operationId: args.data.operationId,
        kind: args.data.kind,
        status: args.data.status ?? ProviderAttemptStatus.PREPARED,
        claimFence: args.data.claimFence,
        requestFingerprint: args.data.requestFingerprint,
        providerRequestId: args.data.providerRequestId ?? null,
        providerObjectId: args.data.providerObjectId ?? null,
      };
      this.attempts.set(id, row);
      return row;
    }),
    update: jest.fn(async (args: { where: { id: string }; data: Partial<AttemptRow> }) => {
      const att = this.attempts.get(args.where.id);
      if (!att) {
        throw new Error('Attempt not found');
      }
      Object.assign(att, args.data);
      return att;
    }),
  };

  readonly paymentEvent = {
    findFirst: jest.fn(async (args: { where: { paymentId: string } }) => {
      for (const ev of this.events) {
        if (ev.paymentId === args.where.paymentId) {
          return ev;
        }
      }
      return null;
    }),
    create: jest.fn(async (args: { data: Omit<PaymentEventRow, 'id'> }) => {
      this.eventIdCounter = this.eventIdCounter + 1n;
      const row: PaymentEventRow = { id: this.eventIdCounter, ...args.data };
      this.events.push(row);
      return row;
    }),
  };

  onUserUpdateManyQuery?: () => Promise<void> | void;

  readonly user = {
    findUnique: jest.fn(async (args: { where: { id: string } }) => {
      return this.users.get(args.where.id) ?? null;
    }),
    updateMany: jest.fn(async (args?: { where: { id: string; stripeCustomerId?: null }; data: { stripeCustomerId: string } }) => {
      if (this.onUserUpdateManyQuery) {
        await this.onUserUpdateManyQuery();
      }
      if (args) {
        const u = this.users.get(args.where.id);
        if (u && (args.where.stripeCustomerId === null ? u.stripeCustomerId === null : true)) {
          u.stripeCustomerId = args.data.stripeCustomerId;
          return { count: 1 };
        }
        return { count: 0 };
      }
      return { count: 1 };
    }),
  };

  $transaction = jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
    const usersBackup = new Map(Array.from(this.users.entries()).map(([k, v]) => [k, { ...v }]));
    try {
      return await cb(this);
    } catch (err) {
      this.users.clear();
      for (const [k, v] of usersBackup) {
        this.users.set(k, v);
      }
      throw err;
    }
  });

  $executeRaw = jest.fn(async () => {
    return 1;
  });

  $queryRaw = jest.fn(async (sql: unknown) => {
    let sqlText = '';
    let values: unknown[] = [];
    if (isRecord(sql)) {
      if (typeof sql.text === 'string') {
        sqlText = sql.text;
      } else if (Array.isArray(sql.strings)) {
        sqlText = sql.strings.join('?');
      }
      if (Array.isArray(sql.values)) {
        values = sql.values;
      }
    }

    const now = Date.now();

    // 1. acquireClaim: UPDATE "fulfillment_workflows" SET "ownerToken" = ... fence = fence + 1
    if (sqlText.includes('UPDATE "fulfillment_workflows"') && sqlText.includes('fence = fence + 1')) {
      const newToken = typeof values[0] === 'string' ? values[0] : randomUUID();
      const durationMs = typeof values[1] === 'number' ? values[1] : 180_000;
      const actorType = typeof values[2] === 'string' ? values[2] : 'SAGA';
      const actorId = typeof values[3] === 'string' ? values[3] : 'actor';
      const intentId = typeof values[4] === 'string' ? values[4] : '';

      for (const wf of this.workflows.values()) {
        if (wf.bookingIntentId === intentId) {
          const isExpiredOrUnowned =
            wf.ownerToken === null ||
            wf.ownerToken === '' ||
            (wf.leaseExpiresAt !== null && wf.leaseExpiresAt.getTime() <= now);

          if (isExpiredOrUnowned) {
            wf.ownerToken = newToken;
            wf.fence = wf.fence + 1n;
            wf.leaseExpiresAt = new Date(now + durationMs);
            wf.renewedAt = new Date(now);
            wf.actorType = actorType;
            wf.actorId = actorId;
            wf.updatedAt = new Date(now);
            return [
              {
                workflowId: wf.id,
                bookingIntentId: wf.bookingIntentId,
                ownerToken: wf.ownerToken,
                fence: wf.fence,
                leaseExpiresAt: wf.leaseExpiresAt,
              },
            ];
          }
          return [];
        }
      }
      return [];
    }

    // 2. releaseClaim mutation: UPDATE "fulfillment_workflows" SET "ownerToken" = NULL
    if (sqlText.includes('UPDATE "fulfillment_workflows"') && sqlText.includes('"ownerToken" = NULL')) {
      const wfId = typeof values[0] === 'string' ? values[0] : '';
      const intentId = typeof values[1] === 'string' ? values[1] : '';
      const ownerToken = typeof values[2] === 'string' ? values[2] : '';
      const fence = typeof values[3] === 'bigint' ? values[3] : 0n;

      const wf = this.workflows.get(wfId);
      if (
        wf &&
        wf.bookingIntentId === intentId &&
        wf.ownerToken === ownerToken &&
        wf.fence === fence &&
        wf.leaseExpiresAt !== null &&
        wf.leaseExpiresAt.getTime() > now
      ) {
        wf.ownerToken = null;
        wf.leaseExpiresAt = null;
        wf.updatedAt = new Date(now);
        return [{ workflowId: wf.id }];
      }
      return [];
    }

    // 3. releaseClaim post-check: SELECT "id" AS "workflowId" ... "ownerToken" IS NULL
    if (sqlText.includes('SELECT "id" AS "workflowId"') && sqlText.includes('"ownerToken" IS NULL')) {
      const wfId = typeof values[0] === 'string' ? values[0] : '';
      const intentId = typeof values[1] === 'string' ? values[1] : '';
      const fence = typeof values[2] === 'bigint' ? values[2] : 0n;

      const wf = this.workflows.get(wfId);
      if (wf && wf.bookingIntentId === intentId && wf.ownerToken === null && wf.fence === fence) {
        return [{ workflowId: wf.id }];
      }
      return [];
    }

    // 4. renewClaim: UPDATE "fulfillment_workflows" SET "leaseExpiresAt" = ...
    if (sqlText.includes('UPDATE "fulfillment_workflows"') && sqlText.includes('renewedAt')) {
      if (this.onRenewClaimQuery) {
        await this.onRenewClaimQuery();
      }
      if (this.renewClaimQueryOverride) {
        const overrideRes = await this.renewClaimQueryOverride();
        if (overrideRes !== undefined) {
          return overrideRes;
        }
      }
      const durationMs = typeof values[0] === 'number' ? values[0] : 180_000;
      const wfId = typeof values[1] === 'string' ? values[1] : '';
      const intentId = typeof values[2] === 'string' ? values[2] : '';
      const ownerToken = typeof values[3] === 'string' ? values[3] : '';
      const fence = typeof values[4] === 'bigint' ? values[4] : 0n;

      const wf = this.workflows.get(wfId);
      if (
        wf &&
        wf.bookingIntentId === intentId &&
        wf.ownerToken === ownerToken &&
        wf.fence === fence &&
        wf.leaseExpiresAt !== null &&
        wf.leaseExpiresAt.getTime() > now
      ) {
        wf.leaseExpiresAt = new Date(now + durationMs);
        wf.renewedAt = new Date(now);
        wf.updatedAt = new Date(now);
        return [
          {
            workflowId: wf.id,
            bookingIntentId: wf.bookingIntentId,
            ownerToken: wf.ownerToken,
            fence: wf.fence,
            leaseExpiresAt: wf.leaseExpiresAt,
          },
        ];
      }
      return [];
    }

    // 5. runFencedTransaction pre/post-check: SELECT "id" AS "workflowId" ... "ownerToken" = ...
    if (sqlText.includes('SELECT "id" AS "workflowId"') && sqlText.includes('"ownerToken" =')) {
      const wfId = typeof values[0] === 'string' ? values[0] : '';
      const intentId = typeof values[1] === 'string' ? values[1] : '';
      const ownerToken = typeof values[2] === 'string' ? values[2] : '';
      const fence = typeof values[3] === 'bigint' ? values[3] : 0n;

      const wf = this.workflows.get(wfId);
      if (
        wf &&
        wf.bookingIntentId === intentId &&
        wf.ownerToken === ownerToken &&
        wf.fence === fence &&
        wf.leaseExpiresAt !== null &&
        wf.leaseExpiresAt.getTime() > now
      ) {
        return [{ workflowId: wf.id }];
      }
      return [];
    }

    // 6. legacy booking_intents SELECT FOR UPDATE
    if (sqlText.includes('booking_intents') && sqlText.includes('FOR UPDATE')) {
      const intentId = typeof values[0] === 'string' ? values[0] : 'intent-123';
      const bi = this.bookingIntents.get(intentId);
      if (bi) {
        return [bi];
      }
      return [
        {
          id: intentId,
          status: 'PENDING',
          paymentAttemptCount: 1,
          confirmedPrice: 100,
          currency: 'USD',
          userId: 'user-123',
        },
      ];
    }

    return [];
  });
}

describe('PaymentService', () => {
  let service: PaymentService;
  let mockPrisma: any;
  let mockStripe: any;
  let mockIdempotency: any;
  let mockAudit: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      bookingIntent: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      payment: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      paymentEvent: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
    };

    mockStripe = {
      createPaymentIntent: jest.fn(),
      cancelPaymentIntent: jest.fn(),
      retrievePaymentIntent: jest.fn(),
      createCustomer: jest.fn(),
    };

    mockIdempotency = {
      computeHash: jest.fn().mockReturnValue('mock-hash'),
      acquireOrReplay: jest.fn().mockResolvedValue({ status: 'acquired' }),
      getResumePoint: jest.fn(),
      updateRecoveryPoint: jest.fn().mockResolvedValue({}),
      completeKey: jest.fn().mockResolvedValue({}),
    };

    mockAudit = {
      createLog: jest.fn().mockResolvedValue({}),
    };

    service = new PaymentService(
      mockPrisma as unknown as PrismaService,
      mockStripe as unknown as StripeService,
      mockIdempotency as unknown as PaymentIdempotencyService,
      mockAudit as unknown as AuditService,
    );
  });

  describe('createPayment - stale-lock retry', () => {
    const dto = {
      bookingIntentId: 'intent-123',
      paymentMethodId: 'pm_123',
      saveCard: false,
    };
    const idempotencyKey = 'key-123';
    const userId = 'user-123';
    const ipAddress = '127.0.0.1';

    beforeEach(() => {
      mockPrisma.$transaction = jest.fn().mockImplementation(async (cb) => cb(mockPrisma));
      mockPrisma.$queryRaw = jest.fn().mockResolvedValue([
        {
          id: 'intent-123',
          status: 'PENDING',
          paymentAttemptCount: 1,
          confirmedPrice: 100,
          currency: 'USD',
          userId: 'user-123',
        },
      ]);
      mockPrisma.$executeRaw = jest.fn().mockResolvedValue(1);
      mockPrisma.bookingIntent.findUnique = jest.fn().mockResolvedValue({
        id: 'intent-123',
        status: 'PENDING',
        paymentAttemptCount: 1,
        confirmedPrice: 100,
        currency: 'USD',
        userId: 'user-123',
      });
      mockPrisma.payment.findFirst = jest.fn();
      mockPrisma.payment.create = jest.fn();
      mockPrisma.user = {
        findUnique: jest.fn().mockResolvedValue({
          email: 'test@example.com',
          stripeCustomerId: 'cus_123',
        }),
        updateMany: jest.fn(),
      };
      mockPrisma.idempotencyKey = {
        findUnique: jest.fn().mockResolvedValue({ id: 'key_id_123' }),
      };
      mockPrisma.paymentEvent = {
        create: jest.fn().mockResolvedValue({}),
      };
      mockAudit.createLog = jest.fn().mockResolvedValue({});
      mockIdempotency.updateRecoveryPoint = jest.fn().mockResolvedValue({});

      mockStripe.createPaymentIntent = jest.fn().mockResolvedValue({
        id: 'pi_123',
        client_secret: 'secret_123',
      });
    });

    it.each([true, false])('keeps a legacy attempt outside enrollment (same key: %s)', async (sameKey) => {
      const previous = process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
      process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = 'true';
      try {
        const intent = {
          id: dto.bookingIntentId,
          userId,
          status: 'AWAITING_PAYMENT',
          paymentAttemptCount: 1,
          confirmedPrice: 100,
          currency: 'USD',
        };
        mockPrisma.bookingIntent.findUnique.mockResolvedValue(intent);
        mockPrisma.$queryRaw.mockResolvedValue([intent]);
        mockPrisma.fulfillmentWorkflow = { findUnique: jest.fn().mockResolvedValue(null) };
        const payment = {
          id: 'payment-123',
          status: 'CREATED',
          amount: 10000,
          currency: 'usd',
          attemptNumber: 1,
          stripePaymentIntentId: 'pi_123',
        };
        mockPrisma.payment.findFirst.mockResolvedValueOnce(sameKey ? payment : null)
          .mockResolvedValueOnce(payment);
        const request = service.createPayment(dto, idempotencyKey, userId, ipAddress);
        if (sameKey) {
          await expect(request).resolves.toMatchObject({ paymentId: payment.id });
          expect(mockStripe.createPaymentIntent.mock.calls[0][4]).toBe('key-123-stripe-intent');
        } else {
          await expect(request).rejects.toThrow(ConflictException);
          expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
        }
        expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
        expect(mockPrisma.payment.create).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
        else process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = previous;
      }
    });

    it('should skip booking intent count increment when payment already exists for the idempotency key', async () => {
      const mockPayment = {
        id: 'payment-123',
        bookingIntentId: 'intent-123',
        attemptNumber: 1,
        idempotencyKeyId: 'key_id_123',
        stripePaymentIntentId: 'pi_123',
        stripeCustomerId: 'cus_123',
        amount: 10000,
        currency: 'usd',
        status: 'CREATED',
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      const response = await service.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
      expect(mockPrisma.payment.create).not.toHaveBeenCalled();
      expect(response).toEqual({
        paymentId: 'payment-123',
        clientSecret: 'secret_123',
        status: 'CREATED',
      });
    });

    it.each(['FAILED', 'EXPIRED', 'CANCELLED'])(
      'allows a second legacy attempt after the first is %s',
      async (status) => {
        const intent = {
          id: dto.bookingIntentId, userId, status: 'AWAITING_PAYMENT',
          paymentAttemptCount: 1, confirmedPrice: 100, currency: 'USD',
        };
        mockPrisma.bookingIntent.findUnique.mockResolvedValue(intent);
        mockPrisma.$queryRaw.mockResolvedValue([intent]);
        mockPrisma.payment.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status });
        mockPrisma.payment.create.mockResolvedValue({ id: 'payment-2', status: 'CREATED' });

        await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress))
          .resolves.toMatchObject({ paymentId: 'payment-2', status: 'CREATED' });
        expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ attemptNumber: 2 }),
        }));
      },
    );

    it('should proceed with incrementing booking intent count and creating payment when no payment exists', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.payment.create.mockResolvedValue({
        id: 'payment-456',
        status: 'CREATED',
      });

      const response = await service.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(mockPrisma.$executeRaw).toHaveBeenCalled();
      expect(mockPrisma.payment.create).toHaveBeenCalled();
      expect(response).toEqual({
        paymentId: 'payment-456',
        clientSecret: 'secret_123',
        status: 'CREATED',
      });
    });

    it('should complete successfully even if paymentAttemptCount is already 2 (exhausted limit) if payment record exists', async () => {
      mockPrisma.bookingIntent.findUnique.mockResolvedValueOnce({
        id: 'intent-123',
        status: 'PENDING',
        paymentAttemptCount: 2,
        confirmedPrice: 100,
        currency: 'USD',
        userId: 'user-123',
      });
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        {
          id: 'intent-123',
          status: 'PENDING',
          paymentAttemptCount: 2,
          confirmedPrice: 100,
          currency: 'USD',
          userId: 'user-123',
        },
      ]);

      const mockPayment = {
        id: 'payment-123',
        bookingIntentId: 'intent-123',
        attemptNumber: 1,
        idempotencyKeyId: 'key_id_123',
        stripePaymentIntentId: 'pi_123',
        stripeCustomerId: 'cus_123',
        amount: 10000,
        currency: 'usd',
        status: 'CREATED',
      };

      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      const response = await service.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
      expect(response).toEqual({
        paymentId: 'payment-123',
        clientSecret: 'secret_123',
        status: 'CREATED',
      });
    });
  });

  describe('createPayment - read-only preflight and cross-user isolation', () => {
    const dto = {
      bookingIntentId: 'intent-preflight',
      paymentMethodId: 'pm_preflight',
      saveCard: false,
    };
    const idempotencyKey = 'key-preflight';
    const userId = 'user-owner';
    const ipAddress = '127.0.0.1';

    it.each([
      ['CONFIRMED', 'false'],
      ['AWAITING_PAYMENT', 'true'],
    ])('replays a scoped response before revalidating a %s booking', async (status, flag) => {
      const previous = process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
      process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = flag;
      try {
        const response = { paymentId: 'payment-existing', clientSecret: '', status: 'PENDING' };
        mockPrisma.bookingIntent.findUnique.mockResolvedValue({
          id: dto.bookingIntentId,
          userId,
          status,
          offerExpiresAt: new Date(0),
          currentAncillarySelectionId: 'changed',
        });
        mockPrisma.idempotencyKey = {
          findUnique: jest.fn().mockResolvedValue({
            customerId: userId,
            requestHash: 'mock-hash',
            requestPath: '/api/bookings/payment/create',
            responseBody: flag === 'true' ? response : JSON.stringify(response),
          }),
        };
        const input = { ...dto, ancillarySelectionId: 'original', ancillarySelectionVersion: 1 };
        await expect(service.createPayment(input, idempotencyKey, userId, ipAddress))
          .resolves.toEqual(response);
        mockIdempotency.computeHash.mockReturnValue('other-hash');
        await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress))
          .rejects.toThrow(status === 'CONFIRMED' ? BadRequestException : GoneException);
        expect(mockIdempotency.acquireOrReplay).not.toHaveBeenCalled();
        expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
        else process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = previous;
      }
    });

    it('rejects with NotFoundException when booking intent does not exist before provider dispatch', async () => {
      mockPrisma.bookingIntent.findUnique.mockResolvedValueOnce(null);

      await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress)).rejects.toThrow(
        NotFoundException,
      );
      expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
    });

    it('rejects cross-user payment attempt with ForbiddenException without calling provider', async () => {
      mockPrisma.bookingIntent.findUnique.mockResolvedValueOnce({
        id: 'intent-preflight',
        userId: 'other-user',
        status: 'PENDING',
        confirmedPrice: 100,
        currency: 'USD',
      });

      await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
    });

    it('rejects expired booking intent with GoneException before provider dispatch', async () => {
      mockPrisma.bookingIntent.findUnique.mockResolvedValueOnce({
        id: 'intent-preflight',
        userId: 'user-owner',
        status: 'PENDING',
        confirmedPrice: 100,
        currency: 'USD',
        intentExpiresAt: new Date(Date.now() - 60_000),
      });

      await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress)).rejects.toThrow(
        GoneException,
      );
      expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
    });

    it('rejects booking intent with non-allowed status with BadRequestException', async () => {
      mockPrisma.bookingIntent.findUnique.mockResolvedValueOnce({
        id: 'intent-preflight',
        userId: 'user-owner',
        status: 'CONFIRMED',
        confirmedPrice: 100,
        currency: 'USD',
      });

      await expect(service.createPayment(dto, idempotencyKey, userId, ipAddress)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockStripe.createPaymentIntent).not.toHaveBeenCalled();
    });
  });

  describe('createPayment - enrolled workflow reservation with real internal collaborators', () => {
    const dto = {
      bookingIntentId: 'intent-enrolled',
      paymentMethodId: 'pm_enrolled',
      saveCard: false,
    };
    const idempotencyKey = 'key-enrolled-1';
    const userId = 'user-enrolled';
    const ipAddress = '127.0.0.1';

    let prismaFixture: ExternalPrismaFixture;
    let mockGateway: {
      createPaymentIntent: jest.Mock;
      observePaymentIntent: jest.Mock;
    };
    let enrolledService: PaymentService;
    let workflowRepo: FulfillmentWorkflowRepository;
    let enrolledProviderOpService: ProviderOperationService;
    const validateForPayment = jest.fn();

    beforeEach(async () => {
      prismaFixture = new ExternalPrismaFixture();

      // Seed fixture state
      prismaFixture.users.set(userId, {
        id: userId,
        email: 'enrolled@example.com',
        stripeCustomerId: 'cus_enrolled',
      });

      prismaFixture.bookingIntents.set('intent-enrolled', {
        id: 'intent-enrolled',
        userId,
        status: 'PENDING',
        confirmedPrice: 100,
        currency: 'USD',
        paymentAttemptCount: 0,
        intentExpiresAt: new Date(Date.now() + 600_000),
        offerExpiresAt: new Date(Date.now() + 600_000),
      });

      prismaFixture.workflows.set('wf-enrolled-1', {
        id: 'wf-enrolled-1',
        bookingIntentId: 'intent-enrolled',
        ownerToken: null,
        fence: 0n,
        leaseExpiresAt: null,
        renewedAt: null,
        actorType: null,
        actorId: null,
        currentPaymentId: null,
        firstUncertainAt: null,
        updatedAt: new Date(),
      });

      prismaFixture.idempotencyKeys.set(idempotencyKey, {
        id: 'key_id_enrolled',
        key: idempotencyKey,
        customerId: userId,
      });

      mockGateway = {
        createPaymentIntent: jest.fn().mockImplementation(async (input, control) => {
          if (control?.beforeInvoke) {
            await control.beforeInvoke();
          }
          return {
            outcome: 'CONFIRMED',
            intentId: 'pi_enrolled_123',
            clientSecret: 'pi_enrolled_123_secret_xyz',
            amount: 10000,
            currency: 'usd',
            rawStatus: 'requires_confirmation',
            observedAt: new Date(),
            provenance: {
              provider: 'STRIPE',
              source: 'HTTP_RESPONSE',
              observedAt: new Date(),
              attemptId: 'att-dispatch-1',
              operationId: 'op-create-1',
              claimFence: 1n,
            },
            linkage: {
              observedStripeCustomerId: 'cus_enrolled',
              observedBookingIntentId: 'intent-enrolled',
              observedPaymentId: input.paymentId,
            },
          };
        }),
        observePaymentIntent: jest.fn(),
      };

      const moduleRef: TestingModule = await Test.createTestingModule({
        providers: [
          PaymentService,
          FulfillmentWorkflowRepository,
          ProviderOperationService,
          { provide: PrismaService, useValue: prismaFixture },
          { provide: StripeService, useValue: mockStripe },
          { provide: PaymentIdempotencyService, useValue: mockIdempotency },
          { provide: AuditService, useValue: mockAudit },
          { provide: PAYMENT_GATEWAY_PORT, useValue: mockGateway },
          { provide: AncillaryPaymentValidationService, useValue: { validateForPayment } },
        ],
      }).compile();

      enrolledService = moduleRef.get(PaymentService);
      workflowRepo = moduleRef.get(FulfillmentWorkflowRepository);
      enrolledProviderOpService = moduleRef.get(ProviderOperationService);
    });

    it('replays an enabled payment without probing enrollment or acquiring a workflow claim', async () => {
      const previous = process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
      process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = 'true';
      try {
        const pending = { paymentId: 'payment-existing', clientSecret: '', status: 'PENDING' };
        mockIdempotency.acquireOrReplay.mockResolvedValueOnce({
          status: 'replay',
          responseBody: JSON.stringify(pending),
        });
        await expect(
          enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress),
        ).resolves.toEqual(pending);
        expect(prismaFixture.fulfillmentWorkflow.findUnique).not.toHaveBeenCalled();
        expect(mockGateway.createPaymentIntent).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY;
        else process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = previous;
      }
    });

    it.each(['unbound', 'mismatched-selection', 'bound'])(
      'resumes only an intact reservation after interruption before dispatch (%s)',
      async (state) => {
        const claim = await workflowRepo.acquireClaim(dto.bookingIntentId, { kind: 'SAGA', actorId: null });
        if (!claim) throw Error('Expected initial claim');
        const { paymentId } = await enrolledProviderOpService.reservePaymentAndIntentCreate(claim, {
          idempotencyKeyId: 'key_id_enrolled',
          attemptNumber: 1,
          amount: 10000,
          currency: 'usd',
          stripeCustomerId: 'cus_enrolled',
        });
        expect(await workflowRepo.releaseClaim(claim)).toBe(true);
        const intent = prismaFixture.bookingIntents.get(dto.bookingIntentId)!;
        if (state !== 'unbound') {
          Object.assign(intent, { status: 'AWAITING_PAYMENT', paymentAttemptCount: 1 });
        }
        const selection = state === 'mismatched-selection'
          ? { ancillarySelectionId: 'free-bag', ancillarySelectionVersion: 1 }
          : {};
        if (state === 'mismatched-selection') {
          Object.assign(intent, { currentAncillarySelectionId: 'free-bag', ancillaryVersion: 1 });
          Object.assign(prismaFixture, {
            ancillarySelection: { findFirst: jest.fn().mockResolvedValue({ validatedGrandTotal: '100.00' }) },
          });
        }
        const request = enrolledService.createPayment({ ...dto, ...selection }, idempotencyKey, userId, ipAddress);
        if (state === 'bound') {
          await expect(request).resolves.toMatchObject({ paymentId, status: 'CREATED' });
          expect(mockGateway.createPaymentIntent).toHaveBeenCalledTimes(1);
        } else {
          await expect(request).rejects.toThrow(ConflictException);
          expect(mockGateway.createPaymentIntent).not.toHaveBeenCalled();
          expect(prismaFixture.attempts.size).toBe(0);
        }
        expect(prismaFixture.payments.size).toBe(1);
        expect(prismaFixture.bookingIntent.update).not.toHaveBeenCalled();
      },
    );

    it('binds the validated selection before dispatch and reuses that payment after a lost response', async () => {
      const input = { ...dto, ancillarySelectionId: 'selected-bag', ancillarySelectionVersion: 2 };
      const intent = prismaFixture.bookingIntents.get(dto.bookingIntentId)!;
      Object.assign(intent, { currentAncillarySelectionId: 'selected-bag', ancillaryVersion: 2 });
      const selection = {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue({ validatedGrandTotal: '103.50' }),
      };
      Object.assign(prismaFixture, { ancillarySelection: selection });
      validateForPayment.mockResolvedValueOnce({
        selectionId: 'selected-bag',
        selectionVersion: 2,
        currency: 'USD',
        baseAmount: '100.00',
        grandTotal: '103.50',
        services: [{ serviceId: 'bag', quantity: 1 }],
      });
      mockGateway.createPaymentIntent.mockRejectedValueOnce(new Error('response unavailable'));
      const pending = await enrolledService.createPayment(input, idempotencyKey, userId, ipAddress);
      expect(pending).toMatchObject({ status: 'PENDING', clientSecret: '' });
      expect(intent.status).toBe('AWAITING_PAYMENT');
      expect(selection.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockGateway.createPaymentIntent.mock.invocationCallOrder[0],
      );
      expect(prismaFixture.payments.get(pending.paymentId)).toMatchObject({
        amount: 10350,
        stripePaymentIntentId: null,
        ancillarySelectionId: 'selected-bag',
        ancillarySelectionVersion: 2,
      });
      prismaFixture.idempotencyKeys.set('retry', { id: 'retry-id', key: 'retry', customerId: userId });
      await expect(enrolledService.createPayment(input, 'retry', userId, ipAddress)).resolves.toEqual(pending);
      expect(validateForPayment).toHaveBeenCalledTimes(1);
      expect(selection.updateMany).toHaveBeenCalledTimes(1);
      expect(mockGateway.createPaymentIntent).toHaveBeenCalledTimes(1);
      expect(prismaFixture.payments.size).toBe(1);
    });

    it('dispatches the attempt prepared by the new reservation without a second preparation', async () => {
      const prepare = jest.spyOn(enrolledProviderOpService, 'prepareAttempt');
      const result = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(result.status).toBe('CREATED');
      expect(prepare).not.toHaveBeenCalled();
      expect(mockGateway.createPaymentIntent).toHaveBeenCalledTimes(1);
      const [, control] = mockGateway.createPaymentIntent.mock.calls[0];
      expect(prismaFixture.attempts.get(control.attemptId)).toMatchObject({
        operationId: control.operationId,
        kind: 'DISPATCH',
        claimFence: control.claimFence,
        requestFingerprint: 'sha256:' + createHash('sha256')
          .update(`${dto.bookingIntentId}:${result.paymentId}:1`)
          .digest('hex'),
      });
      expect(prismaFixture.providerAttempt.create.mock.invocationCallOrder[0]).toBeLessThan(
        mockGateway.createPaymentIntent.mock.invocationCallOrder[0],
      );
      expect(prismaFixture.providerAttempt.findMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { operationId: control.operationId }, take: 1 }),
      );
    });

    it('Finding 1 & 7: reserves workflow payment and releases claim atomically allowing immediate next acquisition', async () => {
      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(response.status).toBe('CREATED');
      expect(response.clientSecret).toBe('pi_enrolled_123_secret_xyz');
      expect(response.paymentId).toBeDefined();

      // Verify that claim was atomically released and is immediately available without waiting 180s
      const nextClaim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'immediate-subsequent-caller',
      });
      expect(nextClaim).not.toBeNull();
      expect(nextClaim?.fence).toBe(2n);
    });

    it('Finding 1 regression: clearing owner inside runFencedTransaction rolls back and returns FENCED_OUT', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-fenced-out',
      });
      expect(claim).not.toBeNull();

      if (!claim) {
        throw new Error('Claim was not acquired');
      }

      // Proves Bug 1: runFencedTransaction postcondition strictly requires ownerToken = claim.ownerToken
      const result = await workflowRepo.runFencedTransaction(claim, async (_tx) => {
        const wf = prismaFixture.workflows.get(claim.workflowId);
        if (wf) {
          wf.ownerToken = null;
          wf.leaseExpiresAt = null;
        }
        return 'mutated';
      });

      expect(result).toEqual({ kind: 'FENCED_OUT' });
    });

    it('Finding 2: checks and renews claim in beforeInvoke; returns pending if lease lost during queue wait', async () => {
      mockGateway.createPaymentIntent.mockImplementation(async (_input, control) => {
        // Simulate lease expiration while queued
        prismaFixture.expireLease('wf-enrolled-1');
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_never_reached',
        };
      });

      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(response.status).toBe('PENDING');
      expect(response.clientSecret).toBe('');
    });

    it.each(['new key', 'same pending key'])('Finding 3: verified ready replay through authoritative retrieval matching recorded PI identity (%s)', async (mode) => {
      // First create succeeds
      const firstResponse = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(firstResponse.status).toBe('CREATED');

      const replayKey = mode === 'same pending key' ? idempotencyKey : 'key-replay-2';
      if (mode === 'same pending key') {
        Object.assign(prismaFixture.idempotencyKeys.get(idempotencyKey)!, {
          requestHash: mockIdempotency.computeHash(dto),
          requestPath: '/api/bookings/payment/create',
          responseBody: { status: 'PENDING', paymentId: firstResponse.paymentId, clientSecret: '' },
        });
      }
      prismaFixture.idempotencyKeys.set('key-replay-2', {
        id: 'key_id_replay_2',
        key: 'key-replay-2',
        customerId: userId,
      });

      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'NONFINAL',
          intentId: 'pi_enrolled_123',
          status: 'requires_confirmation',
          rawStatus: 'requires_confirmation',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_123_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: firstResponse.paymentId,
          },
        };
      });

      const replayResponse = await enrolledService.createPayment(dto, replayKey, userId, ipAddress);

      expect(mockGateway.createPaymentIntent).toHaveBeenCalledTimes(1);
      expect(replayResponse.paymentId).toBe(firstResponse.paymentId);
      expect(replayResponse.clientSecret).toBe('pi_enrolled_123_secret_xyz');
      expect(replayResponse.status).toBe('CREATED');
      expect(mockGateway.observePaymentIntent).toHaveBeenCalledWith(
        'pi_enrolled_123',
        expect.objectContaining({
          operationId: expect.any(String),
          attemptId: expect.any(String),
        }),
      );
      expect(mockStripe.retrievePaymentIntent).not.toHaveBeenCalled();
    });

    it('Finding 3 (Review 3): observation with succeeded outcome and capturable=false does not confirm AUTHORIZATION operation', async () => {
      const firstResponse = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(firstResponse.status).toBe('CREATED');

      prismaFixture.idempotencyKeys.set('key-replay-succeeded', {
        id: 'key_id_replay_succeeded',
        key: 'key-replay-succeeded',
        customerId: userId,
      });

      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          status: 'succeeded',
          rawStatus: 'succeeded',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_123_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: firstResponse.paymentId,
          },
        };
      });

      const replayResponse = await enrolledService.createPayment(dto, 'key-replay-succeeded', userId, ipAddress);
      expect(replayResponse.paymentId).toBe(firstResponse.paymentId);
      expect(replayResponse).toMatchObject({ status: 'PENDING', clientSecret: '' });

      for (const op of prismaFixture.operations.values()) {
        if (op.purpose === 'AUTHORIZATION') {
          expect(op.status).not.toBe('CONFIRMED');
        }
      }
    });

    it('Finding 3 (Review 4): confirmed create replay journals read under PAYMENT_INTENT_CREATE, leaves AUTHORIZATION prepared, and returns verified client secret', async () => {
      const firstResponse = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(firstResponse.status).toBe('CREATED');
      expect(firstResponse.clientSecret).toBe('pi_enrolled_123_secret_xyz');

      let initialAuthOp: OperationRow | undefined;
      let initialCreateOp: OperationRow | undefined;
      for (const op of prismaFixture.operations.values()) {
        if (op.purpose === 'AUTHORIZATION') initialAuthOp = op;
        if (op.purpose === 'PAYMENT_INTENT_CREATE') initialCreateOp = op;
      }
      expect(initialCreateOp?.status).toBe(ProviderOperationStatus.CONFIRMED);

      prismaFixture.idempotencyKeys.set('key-replay-observation', {
        id: 'key_id_replay_observation',
        key: 'key-replay-observation',
        customerId: userId,
      });

      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'NONFINAL',
          intentId: 'pi_enrolled_123',
          status: 'requires_confirmation',
          rawStatus: 'requires_confirmation',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_123_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: firstResponse.paymentId,
          },
        };
      });

      const replayResponse = await enrolledService.createPayment(dto, 'key-replay-observation', userId, ipAddress);
      expect(replayResponse.paymentId).toBe(firstResponse.paymentId);
      expect(replayResponse.status).toBe('CREATED');
      expect(replayResponse.clientSecret).toBe('pi_enrolled_123_secret_xyz');

      let readAttemptFound = false;
      for (const att of prismaFixture.attempts.values()) {
        if (att.operationId === initialCreateOp?.id && att.kind === 'RECONCILIATION') {
          readAttemptFound = true;
          expect(att.status).toBe(ProviderAttemptStatus.CONFIRMED);
          break;
        }
      }
      expect(readAttemptFound).toBe(true);

      const currentAuthOp = prismaFixture.operations.get(initialAuthOp?.id ?? '');
      expect(currentAuthOp?.status).not.toBe(ProviderOperationStatus.CONFIRMED);
      expect(currentAuthOp?.status).not.toBe(ProviderOperationStatus.UNRESOLVED);
      for (const att of prismaFixture.attempts.values()) {
        if (att.operationId === initialAuthOp?.id) {
          expect(att.kind).toBe('DISPATCH');
        }
      }
    });

    it('Finding 3 (Review 2): replay returns stable PENDING on provider unavailable without throwing', async () => {
      const firstResponse = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(firstResponse.status).toBe('CREATED');

      prismaFixture.idempotencyKeys.set('key-replay-unavail', {
        id: 'key_id_replay_unavail',
        key: 'key-replay-unavail',
        customerId: userId,
      });

      mockGateway.observePaymentIntent.mockRejectedValueOnce(new Error('Stripe gateway unavailable'));

      const replayResponse = await enrolledService.createPayment(dto, 'key-replay-unavail', userId, ipAddress);
      expect(replayResponse.paymentId).toBe(firstResponse.paymentId);
      expect(replayResponse.status).toBe('PENDING');
      expect(replayResponse.clientSecret).toBe('');
    });

    it('Finding 4: prepares AUTHORIZATION attempt under current fence before exposing secret', async () => {
      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(response.status).toBe('CREATED');

      let authAttemptFound = false;
      for (const attempt of prismaFixture.attempts.values()) {
        const op = prismaFixture.operations.get(attempt.operationId);
        if (op?.purpose === 'AUTHORIZATION' && attempt.status === 'PREPARED') {
          authAttemptFound = true;
          expect(attempt.claimFence).toBe(1n);
          expect(attempt.kind).toBe('DISPATCH');
          expect(attempt.requestFingerprint).toBe(
            'sha256:' +
              createHash('sha256')
                .update(`${dto.bookingIntentId}:${response.paymentId}:auth:1`)
                .digest('hex'),
          );
          break;
        }
      }
      expect(authAttemptFound).toBe(true);
    });

    it('Finding 5: normalizes outcome to UNRESOLVED and does not expose secret when raw currency or amount mismatched', async () => {
      mockGateway.createPaymentIntent.mockImplementation(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          clientSecret: 'pi_enrolled_123_secret_xyz',
          amount: 9999, // Mismatched amount
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(response.status).toBe('PENDING');
      expect(response.clientSecret).toBe('');

      // Verify linkage flags in event are not fabricated
      const event = prismaFixture.events.find((e) => e.eventType === 'PAYMENT_INTENT_UNRESOLVED');
      expect(event?.offerMatched).toBe(false);
      expect(event?.passengerSetMatched).toBe(false);
      expect(event?.itineraryMatched).toBe(false);
    });

    it('Finding 6 (Review 2): rejects clientSecret matching substring rather than canonical intent prefix fresh and replay', async () => {
      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          clientSecret: 'pi_other_secret_pi_enrolled_123',
          amount: 10000,
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(response.status).toBe('PENDING');
      expect(response.clientSecret).toBe('');
    });

    it('Finding 6: admits allowed second creation attempt after definitive failure of attempt 1', async () => {
      // First attempt definitive failure
      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'DEFINITIVE_FAILURE',
          intentId: null,
          clientSecret: null,
          amount: null,
          currency: null,
          observedAt: new Date(),
        };
      });

      const response1 = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(response1.status).toBe('PENDING');

      // Update attempt 1 payment and operation to DEFINITIVE_FAILURE / FAILED per repository requirements
      const pay1 = prismaFixture.payments.get(response1.paymentId);
      if (pay1) {
        pay1.status = PaymentStatus.FAILED;
      }
      for (const op of prismaFixture.operations.values()) {
        if (op.paymentId === response1.paymentId) {
          op.status = ProviderOperationStatus.DEFINITIVE_FAILURE;
        }
      }

      // Second attempt with new idempotency key
      prismaFixture.idempotencyKeys.set('key-attempt-2', {
        id: 'key_id_attempt_2',
        key: 'key-attempt-2',
        customerId: userId,
      });

      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_456',
          clientSecret: 'pi_enrolled_456_secret_abc',
          amount: 10000,
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      const response2 = await enrolledService.createPayment(dto, 'key-attempt-2', userId, ipAddress);

      expect(response2.status).toBe('CREATED');
      expect(response2.clientSecret).toBe('pi_enrolled_456_secret_abc');
      const pay2 = prismaFixture.payments.get(response2.paymentId);
      expect(pay2?.attemptNumber).toBe(2);
    });

    it('Finding 4 (Review 2): retains attempt 2 logical sequence on reload or new-key replay', async () => {
      // 1. Attempt 1 definitive failure
      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'DEFINITIVE_FAILURE',
          intentId: null,
          clientSecret: null,
          amount: null,
          currency: null,
          observedAt: new Date(),
        };
      });

      const response1 = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(response1.status).toBe('PENDING');

      const pay1 = prismaFixture.payments.get(response1.paymentId);
      if (pay1) {
        pay1.status = PaymentStatus.FAILED;
      }
      for (const op of prismaFixture.operations.values()) {
        if (op.paymentId === response1.paymentId) {
          op.status = ProviderOperationStatus.DEFINITIVE_FAILURE;
        }
      }

      // 2. Attempt 2 created
      prismaFixture.idempotencyKeys.set('key-attempt-2-init', {
        id: 'key_id_attempt_2_init',
        key: 'key-attempt-2-init',
        customerId: userId,
      });

      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_attempt2',
          clientSecret: 'pi_enrolled_attempt2_secret_xyz',
          amount: 10000,
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      const response2 = await enrolledService.createPayment(dto, 'key-attempt-2-init', userId, ipAddress);
      expect(response2.status).toBe('CREATED');

      // 3. New request / reload for attempt 2 with a new idempotency key
      prismaFixture.idempotencyKeys.set('key-attempt-2-reload', {
        id: 'key_id_attempt_2_reload',
        key: 'key-attempt-2-reload',
        customerId: userId,
      });

      // Gateway observation for attempt 2
      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'NONFINAL',
          intentId: 'pi_enrolled_attempt2',
          status: 'requires_confirmation',
          rawStatus: 'requires_confirmation',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_attempt2_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: response2.paymentId,
          },
        };
      });

      // Should retain sequence 2 and NOT throw ConflictException (1 !== 2 + 1)
      const replayAttempt2 = await enrolledService.createPayment(dto, 'key-attempt-2-reload', userId, ipAddress);
      expect(replayAttempt2.paymentId).toBe(response2.paymentId);
    });

    it('Finding 7: prevents duplicate dispatch under overlapping calls via mutual exclusion', async () => {
      prismaFixture.idempotencyKeys.set('key-concurrent-B', {
        id: 'key_id_concurrent_B',
        key: 'key-concurrent-B',
        customerId: userId,
      });

      let releaseGate!: () => void;
      let gateReached!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const gateReachedPromise = new Promise<void>((resolve) => {
        gateReached = resolve;
      });

      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        gateReached();
        await gatePromise;
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          clientSecret: 'pi_enrolled_123_secret_xyz',
          amount: 10000,
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      const callAPromise = enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      await gateReachedPromise;
      const callBPromise = enrolledService.createPayment(dto, 'key-concurrent-B', userId, ipAddress);

      // Finding 4 (Review 3): Call B resolves to stable PENDING while Call A holds the claim, without dispatch
      const resB = await callBPromise;
      expect(resB.status).toBe('PENDING');
      expect(resB.clientSecret).toBe('');
      expect(resB.paymentId).toBeDefined();

      releaseGate();
      const resA = await callAPromise;
      expect(resA.status).toBe('CREATED');
      expect(resB.paymentId).toBe(resA.paymentId);
      expect(mockGateway.createPaymentIntent).toHaveBeenCalledTimes(1);

      // Call B retries after Call A completes: re-acquires claim and converges to the same payment reference
      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'NONFINAL',
          intentId: 'pi_enrolled_123',
          status: 'requires_confirmation',
          rawStatus: 'requires_confirmation',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_123_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: resA.paymentId,
          },
        };
      });

      const resBRetry = await enrolledService.createPayment(dto, 'key-concurrent-B', userId, ipAddress);
      expect(resBRetry.paymentId).toBe(resA.paymentId);
      expect(resBRetry.status).toBe('CREATED');
      expect(resBRetry.clientSecret).toBe('pi_enrolled_123_secret_xyz');
    });

    it('throws ConflictException when overlapping call arrives before payment reservation exists', async () => {
      jest.spyOn(workflowRepo, 'acquireClaim').mockResolvedValueOnce(null);

      await expect(
        enrolledService.createPayment(dto, 'key-before-reservation', userId, ipAddress),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 3 (Review 4): ProviderOperationService prepares and records read-observation attempt on confirmed create without altering operation status or payment state', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-read-observation',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const op = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_123',
        },
      });

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_enrolled',
          stripePaymentIntentId: 'pi_enrolled_123',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });
      const wf = prismaFixture.workflows.get(claim.workflowId);
      if (wf) wf.currentPaymentId = pay.id;
      const opObj = prismaFixture.operations.get(op.id);
      if (opObj) opObj.paymentId = pay.id;

      const providerOpService = enrolledProviderOpService;
      const readAttempt = await providerOpService.prepareReadObservationAttempt(claim, {
        operationId: op.id,
        requestFingerprint: 'sha256:read-attempt-1',
      });

      expect(readAttempt.kind).toBe('RECONCILIATION');
      expect(readAttempt.operationId).toBe(op.id);

      const recordRes = await providerOpService.recordReadObservationOutcome(claim, {
        attemptId: readAttempt.id,
        outcome: 'CONFIRMED',
        eventType: 'PAYMENT_INTENT_OBSERVED',
        providerObjectId: 'pi_enrolled_123',
        amount: 10000,
        currency: 'usd',
        observedAt: new Date(),
        safeEvidence: {
          providerStatus: 'requires_confirmation',
          providerEventId: null,
          evidenceSource: 'AUTHORITATIVE_READ',
          linkage: {
            bookingIntentMatched: true,
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      });

      expect(recordRes.kind).toBe('ADVANCED');
      const updatedOp = prismaFixture.operations.get(op.id);
      expect(updatedOp?.status).toBe(ProviderOperationStatus.CONFIRMED);
      const updatedPay = prismaFixture.payments.get(pay.id);
      expect(updatedPay?.status).toBe(PaymentStatus.CREATED);
    });

    it('Finding 3 (Review 5): prepareReadObservationAttempt requires non-null paymentId and matching canonical providerObjectId, and completion rejects null payment or mismatched object', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-exact-scope',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      // 1. Operation with null paymentId must fail closed with ConflictException
      const opNullPay = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 10,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_scope',
          paymentId: null,
        },
      });

      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opNullPay.id,
          requestFingerprint: 'sha256:read-attempt-scope-1',
        }),
      ).rejects.toThrow(ConflictException);

      // 2. Operation with mismatched providerObjectId vs linked Payment must fail closed
      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_scope',
          stripePaymentIntentId: 'pi_canonical_123',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });
      const wfFinding3 = prismaFixture.workflows.get(claim.workflowId);
      if (wfFinding3) wfFinding3.currentPaymentId = pay.id;
      const opMismatched = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_mismatched_different',
          paymentId: pay.id,
        },
      });

      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opMismatched.id,
          requestFingerprint: 'sha256:read-attempt-scope-2',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 4 (Review 5): read observation requires durable read-observation:v1 discriminator and rejects ordinary attempt passed to read completion', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-durable-read',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_discrim',
          stripePaymentIntentId: 'pi_enrolled_discrim',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      // Spec classification: In approved spec, operation logicalSequence must match payment attemptNumber
      // and workflow.currentPaymentId must match the linked payment for valid read capability.
      const wfDiscrim = prismaFixture.workflows.get(claim.workflowId);
      if (wfDiscrim) wfDiscrim.currentPaymentId = pay.id;

      const op = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_discrim',
        },
      });

      // 1. prepareReadObservationAttempt must persist providerRequestId = 'read-observation:v1'
      const readAttempt = await enrolledProviderOpService.prepareReadObservationAttempt(claim, {
        operationId: op.id,
        requestFingerprint: 'sha256:read-attempt-discrim',
      });
      const persistedAttempt = prismaFixture.attempts.get(readAttempt.id);
      expect(persistedAttempt?.providerRequestId).toBe('read-observation:v1');

      // 2. An ordinary reconciliation attempt without the discriminator must be REJECTED by recordReadObservationOutcome
      const ordinaryAttemptRow = await prismaFixture.providerAttempt.create({
        data: {
          operationId: op.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: claim.fence,
          requestFingerprint: 'sha256:ordinary-recon',
          providerRequestId: null,
        },
      });

      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(claim, {
          attemptId: ordinaryAttemptRow.id,
          outcome: 'CONFIRMED',
          eventType: 'PAYMENT_INTENT_OBSERVED',
          providerObjectId: 'pi_enrolled_discrim',
          amount: 10000,
          currency: 'usd',
          observedAt: new Date(),
          safeEvidence: null,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 4 (Review 5): handles unfinished read-only attempts after process death with conservative closure and connects closure in PaymentService replay', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-unfinished-read',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_unfinished',
          stripePaymentIntentId: 'pi_enrolled_unfinished',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      const wfUnfinished = prismaFixture.workflows.get(claim.workflowId);
      if (wfUnfinished) wfUnfinished.currentPaymentId = pay.id;

      const op = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_unfinished',
        },
      });

      // Simulated crashed process: prepared read-observation attempt left in PREPARED state
      const initialFence = 100n;
      const unfinishedReadRow = await prismaFixture.providerAttempt.create({
        data: {
          operationId: op.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: initialFence,
          requestFingerprint: 'sha256:crashed-read-attempt',
          providerRequestId: 'read-observation:v1',
        },
      });

      // Simulated old ordinary unfinished mutation reconciliation: must NOT be touched
      const ordinaryRow = await prismaFixture.providerAttempt.create({
        data: {
          operationId: op.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: initialFence,
          requestFingerprint: 'sha256:ordinary-unfinished',
          providerRequestId: null,
        },
      });

      // Subsequent current owner invokes closeUnfinishedReadObservationAttempts
      const closeResult = await enrolledProviderOpService.closeUnfinishedReadObservationAttempts(claim, {
        operationId: op.id,
      });

      expect(closeResult.closedCount).toBe(1);
      expect(closeResult.closedAttemptIds).toEqual([unfinishedReadRow.id]);

      // Assert read-only attempt is closed as UNRESOLVED with original fence preserved
      const updatedReadAttempt = prismaFixture.attempts.get(unfinishedReadRow.id);
      expect(updatedReadAttempt?.status).toBe(ProviderAttemptStatus.UNRESOLVED);
      expect(updatedReadAttempt?.claimFence).toBe(initialFence);
      expect(updatedReadAttempt?.completedAt).toBeInstanceOf(Date);

      // Assert ordinary reconciliation attempt was NOT touched
      const updatedOrdinaryAttempt = prismaFixture.attempts.get(ordinaryRow.id);
      expect(updatedOrdinaryAttempt?.status).toBe(ProviderAttemptStatus.PREPARED);
      expect(updatedOrdinaryAttempt?.completedAt).toBeUndefined();

      // Assert no mutation to parent operation or payment
      const updatedOp = prismaFixture.operations.get(op.id);
      expect(updatedOp?.status).toBe(ProviderOperationStatus.CONFIRMED);
      const updatedPay = prismaFixture.payments.get(pay.id);
      expect(updatedPay?.status).toBe(PaymentStatus.CREATED);
    });

    it('Finding 5 (Review 5): claim lost while customer write is pending commits no customer update and returns stable PENDING', async () => {
      // Seed user with null stripeCustomerId
      const u = prismaFixture.users.get(userId);
      if (u) {
        u.stripeCustomerId = null;
      }

      // Seed existing durable payment reference on workflow
      const existingPay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: 'wf-enrolled-1',
          attemptNumber: 1,
          idempotencyKeyId: 'key-existing-barrier',
          stripePaymentIntentId: 'pi_barrier_existing',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.RESERVED,
        },
      });
      const wf = prismaFixture.workflows.get('wf-enrolled-1');
      if (wf) {
        wf.currentPaymentId = existingPay.id;
      }

      // Mock stripeService.createCustomer to return a new customer ID
      mockStripe.createCustomer.mockResolvedValueOnce({
        id: 'cus_new_barrier_123',
      });

      // External customer DB barrier: simulate claim takeover while customer write is pending
      prismaFixture.idempotencyKeys.set('key-barrier-race', {
        id: 'key_id_barrier',
        key: 'key-barrier-race',
        customerId: userId,
      });

      prismaFixture.onUserUpdateManyQuery = async () => {
        prismaFixture.takeoverClaim('wf-enrolled-1');
      };

      const response = await enrolledService.createPayment(dto, 'key-barrier-race', userId, ipAddress);

      // Assert stable PENDING returned with existing durable payment ID
      expect(response.status).toBe('PENDING');
      expect(response.paymentId).toBe(existingPay.id);
      expect(response.clientSecret).toBe('');

      // Critical safety invariant: NO customer ID was committed to the DB because claim was lost
      const persistedUser = prismaFixture.users.get(userId);
      expect(persistedUser?.stripeCustomerId).toBeNull();
    });

    it('Finding 2 (Review 5): public read capability rejects invalid provider, purpose, or non-terminal status, and validates current authority', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-journal-safety-1',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_safety1',
          stripePaymentIntentId: 'pi_enrolled_safety1',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      const wfSafety1 = prismaFixture.workflows.get(claim.workflowId);
      if (wfSafety1) wfSafety1.currentPaymentId = pay.id;

      // 1. Invalid provider (DUFFEL) rejects
      const opDuffel = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: ProviderKind.DUFFEL,
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_safety1',
        },
      });
      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opDuffel.id,
          requestFingerprint: 'sha256:safety-duffel',
        }),
      ).rejects.toThrow(ConflictException);

      // 2. Invalid purpose (AUTHORIZATION) rejects
      const opAuth = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: ProviderOperationPurpose.AUTHORIZATION,
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_safety1',
        },
      });
      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opAuth.id,
          requestFingerprint: 'sha256:safety-auth',
        }),
      ).rejects.toThrow(ConflictException);

      // 3. Non-terminal status (PREPARED / NOT_STARTED) rejects
      const opPrepared = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.PREPARED,
          providerObjectId: 'pi_enrolled_safety1',
        },
      });
      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opPrepared.id,
          requestFingerprint: 'sha256:safety-prepared',
        }),
      ).rejects.toThrow(ConflictException);

      // 4. Stale claim authority (lease expired) rejects preparation
      prismaFixture.expireLease(claim.workflowId);
      const opValid = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_safety1',
        },
      });
      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opValid.id,
          requestFingerprint: 'sha256:safety-expired',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 2 (Review 5): recordReadObservationOutcome records sanitized event, updates attempt status/timestamp, and supports stale authority without mutating domain state', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-journal-safety-2',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_safety2',
          stripePaymentIntentId: 'pi_enrolled_safety2',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      const wfSafety2 = prismaFixture.workflows.get(claim.workflowId);
      if (wfSafety2) wfSafety2.currentPaymentId = pay.id;

      const op = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_safety2',
        },
      });

      // 1. Prepare read observation
      const readAttempt = await enrolledProviderOpService.prepareReadObservationAttempt(claim, {
        operationId: op.id,
        requestFingerprint: 'sha256:safety-read-2',
      });

      // 2. Normal completion under current authority (outcome = CONFIRMED)
      const observedAt = new Date('2026-10-11T12:00:00Z');
      const result = await enrolledProviderOpService.recordReadObservationOutcome(claim, {
        attemptId: readAttempt.id,
        outcome: 'CONFIRMED',
        eventType: 'PAYMENT_INTENT_OBSERVED',
        providerObjectId: 'pi_enrolled_safety2',
        amount: 10000,
        currency: 'usd',
        observedAt,
        safeEvidence: {
          providerStatus: 'requires_confirmation',
          providerEventId: 'evt_stripe_123',
          evidenceSource: 'AUTHORITATIVE_READ',
          linkage: {
            bookingIntentMatched: true,
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      });

      expect(result.kind).toBe('ADVANCED');

      // Assert attempt status updated to CONFIRMED, completedAt set to observedAt
      const completedAttempt = prismaFixture.attempts.get(readAttempt.id);
      expect(completedAttempt?.status).toBe(ProviderAttemptStatus.CONFIRMED);
      expect(completedAttempt?.completedAt).toEqual(observedAt);
      expect(completedAttempt?.normalizedOutcome).toBe('CONFIRMED');

      // Assert event created with readObservation: true, correct previous/new status, no domain mutation
      const event = prismaFixture.events.find((e) => e.providerAttemptId === readAttempt.id);
      expect(event).toBeDefined();
      expect(event?.eventType).toBe('PAYMENT_INTENT_OBSERVED');
      expect(event?.previousStatus).toBe(PaymentStatus.CREATED);
      expect(event?.newStatus).toBe(PaymentStatus.CREATED);
      expect(isRecord(event?.metadata)).toBe(true);
      if (isRecord(event?.metadata)) {
        expect(event.metadata.readObservation).toBe(true);
        expect(event.metadata.providerStatus).toBe('requires_confirmation');
        expect(event.metadata.providerEventId).toBe('evt_stripe_123');
        expect(event.metadata.providerObjectId).toBe('pi_enrolled_safety2');
      }

      // Assert parent operation and payment status NOT mutated
      expect(prismaFixture.operations.get(op.id)?.status).toBe(ProviderOperationStatus.CONFIRMED);
      expect(prismaFixture.payments.get(pay.id)?.status).toBe(PaymentStatus.CREATED);

      // 3. Stale authority path: simulated claim takeover during another read attempt
      const readAttempt2 = await enrolledProviderOpService.prepareReadObservationAttempt(claim, {
        operationId: op.id,
        requestFingerprint: 'sha256:safety-read-stale',
      });

      // Claim taken over
      prismaFixture.takeoverClaim(claim.workflowId);

      // Completion with stale claim returns EVIDENCE_ONLY and does NOT advance attempt status
      const staleResult = await enrolledProviderOpService.recordReadObservationOutcome(claim, {
        attemptId: readAttempt2.id,
        outcome: 'CONFIRMED',
        eventType: 'PAYMENT_INTENT_OBSERVED',
        providerObjectId: 'pi_enrolled_safety2',
        amount: 10000,
        currency: 'usd',
        observedAt: new Date(),
        safeEvidence: null,
      });

      expect(staleResult.kind).toBe('EVIDENCE_ONLY');
      const staleAttempt = prismaFixture.attempts.get(readAttempt2.id);
      // Attempt status was NOT advanced because claim was stale
      expect(staleAttempt?.status).toBe(ProviderAttemptStatus.PREPARED);
    });

    it('Finding 4 (Review 4): unacquired claim with contradictory workflow or payment scope fails closed with ConflictException', async () => {
      const foreignPaymentId = 'pay-foreign-workflow';
      prismaFixture.payments.set(foreignPaymentId, {
        id: foreignPaymentId,
        bookingIntentId: 'intent-enrolled',
        fulfillmentWorkflowId: 'wf-other-mismatched',
        attemptNumber: 1,
        idempotencyKeyId: 'key-other',
        stripePaymentIntentId: null,
        stripeCustomerId: null,
        amount: 10000,
        currency: 'usd',
        status: PaymentStatus.RESERVED,
      });

      const wf = prismaFixture.workflows.get('wf-enrolled-1');
      if (wf) {
        wf.currentPaymentId = foreignPaymentId;
      }

      jest.spyOn(workflowRepo, 'acquireClaim').mockResolvedValueOnce(null);

      await expect(
        enrolledService.createPayment(dto, 'key-contention-scope', userId, ipAddress),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 1 & 5: release failure refuses to expose secret to caller', async () => {
      mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        // Force releaseClaim to fail on repository
        jest.spyOn(workflowRepo, 'releaseClaim').mockResolvedValueOnce(false);
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          clientSecret: 'pi_enrolled_123_secret_xyz',
          amount: 10000,
          currency: 'usd',
          rawStatus: 'requires_confirmation',
          observedAt: new Date(),
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: input.paymentId,
          },
        };
      });

      await expect(
        enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 1 & 2 (Review 4): deferred DB renewal resolving null after provider response halts domain advancement and yields stable PENDING', async () => {
      jest.useFakeTimers();
      try {
        let timerFired!: () => void;
        const timerFiredPromise = new Promise<void>((r) => { timerFired = r; });

        let allowRenewalResolution!: () => void;
        const renewalResolutionGate = new Promise<void>((r) => { allowRenewalResolution = r; });

        let providerReturned = false;
        let setProviderReturned!: () => void;
        const providerReturnedPromise = new Promise<void>((r) => { setProviderReturned = r; });

        let renewQueryCount = 0;
        prismaFixture.onRenewClaimQuery = async () => {
          renewQueryCount++;
          if (renewQueryCount > 1) {
            timerFired();
            await renewalResolutionGate;
          }
        };
        prismaFixture.renewClaimQueryOverride = () => {
          if (renewQueryCount > 1) {
            return [];
          }
          return undefined;
        };

        mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
          if (control?.beforeInvoke) {
            await control.beforeInvoke();
          }
          jest.advanceTimersByTime(30_000);
          jest.useRealTimers();
          await timerFiredPromise;
          providerReturned = true;
          setProviderReturned();
          return {
            outcome: 'CONFIRMED',
            intentId: 'pi_enrolled_123',
            clientSecret: 'pi_enrolled_123_secret_xyz',
            amount: 10000,
            currency: 'usd',
            rawStatus: 'requires_confirmation',
            observedAt: new Date(),
            linkage: {
              observedStripeCustomerId: 'cus_enrolled',
              observedBookingIntentId: 'intent-enrolled',
              observedPaymentId: input.paymentId,
            },
          };
        });

        const paymentPromise = enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

        await timerFiredPromise;
        await providerReturnedPromise;
        expect(providerReturned).toBe(true);

        // Assert no domain state advancement while renewal is unresolved
        for (const pay of prismaFixture.payments.values()) {
          expect(pay.status).not.toBe(PaymentStatus.CREATED);
        }

        allowRenewalResolution();

        const response = await paymentPromise;
        expect(response.status).toBe('PENDING');
        expect(response.clientSecret).toBe('');

        // Assert domain state was never advanced and no authorization was confirmed
        expect(prismaFixture.events.filter((event) =>
          event.paymentId === response.paymentId && event.eventType === 'PAYMENT_INTENT_CREATED',
        )).toHaveLength(1);
        const pay = prismaFixture.payments.get(response.paymentId);
        expect(pay?.status).toBe(PaymentStatus.RESERVED);
        for (const op of prismaFixture.operations.values()) {
          if (op.purpose === 'AUTHORIZATION') {
            expect(op.status).not.toBe(ProviderOperationStatus.CONFIRMED);
          }
        }
      } finally {
        prismaFixture.onRenewClaimQuery = undefined;
        prismaFixture.renewClaimQueryOverride = undefined;
        jest.useRealTimers();
      }
    });

    it('Finding 1 & 2 (Review 4): deferred DB renewal rejection after provider response halts domain advancement and yields stable PENDING', async () => {
      jest.useFakeTimers();
      try {
        let timerFired!: () => void;
        const timerFiredPromise = new Promise<void>((r) => { timerFired = r; });

        let allowRenewalRejection!: (reason: Error) => void;
        const renewalRejectionGate = new Promise<never>((_, reject) => {
          allowRenewalRejection = reject;
        });

        let providerReturned = false;
        let setProviderReturned!: () => void;
        const providerReturnedPromise = new Promise<void>((r) => { setProviderReturned = r; });

        let renewQueryCount = 0;
        prismaFixture.onRenewClaimQuery = async () => {
          renewQueryCount++;
          if (renewQueryCount > 1) {
            timerFired();
            await renewalRejectionGate;
          }
        };

        mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
          if (control?.beforeInvoke) {
            await control.beforeInvoke();
          }
          jest.advanceTimersByTime(30_000);
          jest.useRealTimers();
          await timerFiredPromise;
          providerReturned = true;
          setProviderReturned();
          return {
            outcome: 'CONFIRMED',
            intentId: 'pi_enrolled_123',
            clientSecret: 'pi_enrolled_123_secret_xyz',
            amount: 10000,
            currency: 'usd',
            rawStatus: 'requires_confirmation',
            observedAt: new Date(),
            linkage: {
              observedStripeCustomerId: 'cus_enrolled',
              observedBookingIntentId: 'intent-enrolled',
              observedPaymentId: input.paymentId,
            },
          };
        });

        const paymentPromise = enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

        await timerFiredPromise;
        await providerReturnedPromise;
        expect(providerReturned).toBe(true);

        // Assert no domain state advancement while renewal query is unresolved
        for (const pay of prismaFixture.payments.values()) {
          expect(pay.status).not.toBe(PaymentStatus.CREATED);
        }

        allowRenewalRejection(new Error('Network failure on renewal query'));

        const response = await paymentPromise;
        expect(response.status).toBe('PENDING');
        expect(response.clientSecret).toBe('');

        // Assert domain state was never advanced and no authorization was confirmed
        expect(prismaFixture.events.filter((event) =>
          event.paymentId === response.paymentId && event.eventType === 'PAYMENT_INTENT_CREATED',
        )).toHaveLength(1);
        const pay = prismaFixture.payments.get(response.paymentId);
        expect(pay?.status).toBe(PaymentStatus.RESERVED);
        for (const op of prismaFixture.operations.values()) {
          if (op.purpose === 'AUTHORIZATION') {
            expect(op.status).not.toBe(ProviderOperationStatus.CONFIRMED);
          }
        }
      } finally {
        prismaFixture.onRenewClaimQuery = undefined;
        prismaFixture.renewClaimQueryOverride = undefined;
        jest.useRealTimers();
      }
    });

    it('returns stable pending reference when PI-create response is lost or unresolved without calling legacy cancel', async () => {
      mockGateway.createPaymentIntent.mockRejectedValue(new Error('Stripe API timeout / connection reset'));

      const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

      expect(mockStripe.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(response.status).toBe('PENDING');
      expect(response.clientSecret).toBe('');
    });

    it('throws ConflictException and refuses to expose client secret when claim fence is lost during outcome recording', async () => {
      mockGateway.createPaymentIntent.mockImplementation(async (input, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        // Takeover claim fence during outcome recording
        prismaFixture.takeoverClaim('wf-enrolled-1');
        return {
          outcome: 'CONFIRMED',
          intentId: 'pi_enrolled_123',
          clientSecret: 'pi_enrolled_123_secret_xyz',
          amount: 10000,
          currency: 'usd',
          observedAt: new Date(),
        };
      });

      await expect(
        enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress),
      ).rejects.toThrow(ConflictException);

      expect(mockStripe.cancelPaymentIntent).not.toHaveBeenCalled();
    });

    it('Finding 1 (Review 6): temporary customer-write suspension skips interval tick without clearing timer, and subsequent long provider await preserves renewals and claim ownership', async () => {
      jest.useFakeTimers();
      try {
        const u = prismaFixture.users.get(userId);
        if (u) {
          u.stripeCustomerId = null;
        }

        mockStripe.createCustomer.mockResolvedValueOnce({
          id: 'cus_newlongprovider123',
        });

        let renewalTicksDuringCustomerWrite = 0;
        let renewalsDuringProviderWait = 0;
        let providerPhaseStarted = false;

        prismaFixture.onUserUpdateManyQuery = async () => {
          // While user.updateMany is pending in customer write, timerSuspended is true
          jest.advanceTimersByTime(30_000);
          renewalTicksDuringCustomerWrite++;
        };

        prismaFixture.onRenewClaimQuery = async () => {
          if (providerPhaseStarted) {
            renewalsDuringProviderWait++;
          }
        };

        mockGateway.createPaymentIntent.mockImplementationOnce(async (input, control) => {
          if (control?.beforeInvoke) {
            await control.beforeInvoke();
          }
          providerPhaseStarted = true;
          // Subsequent long provider wait: advance another 30 seconds
          jest.advanceTimersByTime(30_000);
          jest.useRealTimers();

          return {
            outcome: 'CONFIRMED',
            intentId: 'pi_enrolled_long_provider',
            clientSecret: 'pi_enrolled_long_provider_secret_xyz',
            amount: 10000,
            currency: 'usd',
            rawStatus: 'requires_confirmation',
            observedAt: new Date(),
            linkage: {
              observedStripeCustomerId: 'cus_newlongprovider123',
              observedBookingIntentId: 'intent-enrolled',
              observedPaymentId: input.paymentId,
            },
          };
        });

        const response = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);

        expect(renewalTicksDuringCustomerWrite).toBe(1);
        expect(renewalsDuringProviderWait).toBeGreaterThanOrEqual(1);
        expect(response.status).toBe('CREATED');
        expect(response.clientSecret).toBe('pi_enrolled_long_provider_secret_xyz');
      } finally {
        prismaFixture.onUserUpdateManyQuery = undefined;
        prismaFixture.onRenewClaimQuery = undefined;
        jest.useRealTimers();
      }
    });

    it('Finding 2 (Review 6): preparation and completion require atomic current payment and matching logicalSequence == attemptNumber identity', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-exact-read-scope',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay1 = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_scope_exact_1',
          stripePaymentIntentId: 'pi_enrolled_scope_exact_1',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      // Set workflow.currentPaymentId to pay1.id
      const wf = prismaFixture.workflows.get(claim.workflowId);
      if (wf) wf.currentPaymentId = pay1.id;

      // 1. Contradictory logicalSequence: operation has sequence 2, payment has attemptNumber 1
      const opContradictorySeq = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay1.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 2,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_scope_exact_1',
        },
      });

      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opContradictorySeq.id,
          requestFingerprint: 'sha256:contradictory-seq',
        }),
      ).rejects.toThrow(ConflictException);

      // 2. Historical/non-current payment: workflow currentPaymentId has moved to pay2, operation belongs to pay1
      const pay2 = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 2,
          idempotencyKeyId: 'key_id_scope_exact_2',
          stripePaymentIntentId: 'pi_enrolled_scope_exact_2',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });
      if (wf) wf.currentPaymentId = pay2.id;

      // Operation valid for pay1 (seq 1 == attemptNumber 1), but pay1 is historical
      const opHistoricalPay1 = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay1.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_scope_exact_1',
        },
      });

      await expect(
        enrolledProviderOpService.prepareReadObservationAttempt(claim, {
          operationId: opHistoricalPay1.id,
          requestFingerprint: 'sha256:historical-pay1',
        }),
      ).rejects.toThrow(ConflictException);

      // 3. recordReadObservationOutcome rejects contradictory sequence and non-current payment
      const historicalAttempt = await prismaFixture.providerAttempt.create({
        data: {
          operationId: opHistoricalPay1.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: claim.fence,
          requestFingerprint: 'sha256:hist-attempt',
          providerRequestId: 'read-observation:v1',
        },
      });

      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(claim, {
          attemptId: historicalAttempt.id,
          outcome: 'CONFIRMED',
          eventType: 'PAYMENT_INTENT_OBSERVED',
          providerObjectId: 'pi_enrolled_scope_exact_1',
          amount: 10000,
          currency: 'usd',
          observedAt: new Date(),
          safeEvidence: {
            providerStatus: 'requires_confirmation',
            providerEventId: null,
            evidenceSource: 'AUTHORITATIVE_READ',
            linkage: {
              bookingIntentMatched: true,
              offerMatched: false,
              passengerSetMatched: false,
              itineraryMatched: false,
            },
          },
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('Finding 3 (Review 6): recordReadObservationOutcome validates runtime allowlists for outcome, dedicated authoritative-read source, and linkage booleans', async () => {
      const claim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-runtime-guards',
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Claim null');

      const pay = await prismaFixture.payment.create({
        data: {
          bookingIntentId: 'intent-enrolled',
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: 1,
          idempotencyKeyId: 'key_id_runtime_guard',
          stripePaymentIntentId: 'pi_enrolled_runtime_guard',
          amount: 10000,
          currency: 'usd',
          status: PaymentStatus.CREATED,
        },
      });

      const wf = prismaFixture.workflows.get(claim.workflowId);
      if (wf) wf.currentPaymentId = pay.id;

      const op = await prismaFixture.providerOperation.create({
        data: {
          workflowId: claim.workflowId,
          paymentId: pay.id,
          provider: 'STRIPE',
          purpose: 'PAYMENT_INTENT_CREATE',
          logicalSequence: 1,
          status: ProviderOperationStatus.CONFIRMED,
          providerObjectId: 'pi_enrolled_runtime_guard',
        },
      });

      const readAttempt = await enrolledProviderOpService.prepareReadObservationAttempt(claim, {
        operationId: op.id,
        requestFingerprint: 'sha256:runtime-guard-attempt',
      });

      const baseValidInput = {
        attemptId: readAttempt.id,
        outcome: 'CONFIRMED' as const,
        eventType: 'PAYMENT_INTENT_OBSERVED',
        providerObjectId: 'pi_enrolled_runtime_guard',
        amount: 10000,
        currency: 'usd',
        observedAt: new Date(),
        safeEvidence: {
          providerStatus: 'requires_confirmation',
          providerEventId: null,
          evidenceSource: 'AUTHORITATIVE_READ' as const,
          linkage: {
            bookingIntentMatched: true,
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      };

      // 1. Invalid normalized outcome rejects with BadRequestException
      const invalidOutcomeInput: unknown = {
        ...baseValidInput,
        outcome: 'FORGED_INVALID_OUTCOME',
      };
      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(
          claim,
          invalidOutcomeInput,
        ),
      ).rejects.toThrow(BadRequestException);

      // 2. Dedicated read seam rejects non-AUTHORITATIVE_READ sources (e.g. forged HTTP_RESPONSE)
      const forgedSourceInput: unknown = {
        ...baseValidInput,
        safeEvidence: {
          ...baseValidInput.safeEvidence,
          evidenceSource: 'HTTP_RESPONSE',
        },
      };
      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(
          claim,
          forgedSourceInput,
        ),
      ).rejects.toThrow(BadRequestException);

      // 3. Linkage booleans containing non-boolean string flags reject with BadRequestException
      const forgedLinkageInput: unknown = {
        ...baseValidInput,
        safeEvidence: {
          ...baseValidInput.safeEvidence,
          linkage: {
            bookingIntentMatched: 'true', // string instead of boolean
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      };
      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(
          claim,
          forgedLinkageInput,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('Finding 4 (Review 6): covers repeated closure/completion and resumed public PaymentService replay with orphan read attempt', async () => {
      // 1. Initial payment creation to establish enrolled workflow, payment, and confirmed PAYMENT_INTENT_CREATE operation
      const firstResponse = await enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress);
      expect(firstResponse.status).toBe('CREATED');
      expect(firstResponse.clientSecret).toBe('pi_enrolled_123_secret_xyz');

      let createOp: OperationRow | undefined;
      for (const op of prismaFixture.operations.values()) {
        if (op.purpose === 'PAYMENT_INTENT_CREATE') {
          createOp = op;
          break;
        }
      }
      expect(createOp).toBeDefined();
      if (!createOp) throw new Error('createOp undefined');
      expect(createOp.status).toBe(ProviderOperationStatus.CONFIRMED);

      // Verify initial ordinary dispatch attempt is present
      let ordinaryDispatchAttempt: AttemptRow | undefined;
      for (const att of prismaFixture.attempts.values()) {
        if (att.operationId === createOp.id && att.kind === 'DISPATCH') {
          ordinaryDispatchAttempt = att;
          break;
        }
      }
      expect(ordinaryDispatchAttempt).toBeDefined();

      // 2. Simulate crashed previous process leaving an unfinished read-observation orphan
      const crashedFence = 200n;
      const orphanReadAttempt = await prismaFixture.providerAttempt.create({
        data: {
          operationId: createOp.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: crashedFence,
          requestFingerprint: 'sha256:crashed-orphan-read-attempt',
          providerRequestId: 'read-observation:v1',
        },
      });

      // 3. Configure mock gateway for authoritative read during resumed public replay
      prismaFixture.idempotencyKeys.set('key-replay-orphan-public', {
        id: 'key_id_replay_orphan_public',
        key: 'key-replay-orphan-public',
        customerId: userId,
      });

      mockGateway.observePaymentIntent.mockImplementationOnce(async (intentId, control) => {
        if (control?.beforeInvoke) {
          await control.beforeInvoke();
        }
        return {
          outcome: 'NONFINAL',
          intentId: 'pi_enrolled_123',
          status: 'requires_confirmation',
          rawStatus: 'requires_confirmation',
          amount: 10000,
          currency: 'usd',
          capturable: false,
          expiresAt: null,
          clientSecretPresent: true,
          clientSecret: 'pi_enrolled_123_secret_xyz',
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'AUTHORITATIVE_READ',
            observedAt: new Date(),
            attemptId: control?.attemptId,
            operationId: control?.operationId,
            claimFence: control?.claimFence,
          },
          linkage: {
            observedStripeCustomerId: 'cus_enrolled',
            observedBookingIntentId: 'intent-enrolled',
            observedPaymentId: firstResponse.paymentId,
          },
        };
      });

      // 4. Invoke resumed public PaymentService replay
      const replayResponse = await enrolledService.createPayment(
        dto,
        'key-replay-orphan-public',
        userId,
        ipAddress,
      );

      // Verify public response
      expect(replayResponse.paymentId).toBe(firstResponse.paymentId);
      expect(replayResponse.status).toBe('CREATED');
      expect(replayResponse.clientSecret).toBe('pi_enrolled_123_secret_xyz');

      // 5. Verify orphan read attempt was safely closed with original fence preserved
      const updatedOrphan = prismaFixture.attempts.get(orphanReadAttempt.id);
      expect(updatedOrphan?.status).toBe(ProviderAttemptStatus.UNRESOLVED);
      expect(updatedOrphan?.claimFence).toBe(crashedFence);
      expect(updatedOrphan?.completedAt).toBeInstanceOf(Date);

      // 6. Verify ordinary dispatch attempt was untouched
      if (ordinaryDispatchAttempt) {
        const updatedOrdinary = prismaFixture.attempts.get(ordinaryDispatchAttempt.id);
        expect(updatedOrdinary?.status).toBe(ordinaryDispatchAttempt.status);
        expect(updatedOrdinary?.providerRequestId).toBeNull();
      }

      // 7. Repeated closure semantics: invoking closure again finds 0 attempts and does not mutate state
      const currentClaim = await workflowRepo.acquireClaim('intent-enrolled', {
        kind: 'SAGA',
        actorId: 'test-repeated-closure',
      });
      expect(currentClaim).not.toBeNull();
      if (!currentClaim) throw new Error('currentClaim null');

      const repeatedClose = await enrolledProviderOpService.closeUnfinishedReadObservationAttempts(
        currentClaim,
        { operationId: createOp.id },
      );
      expect(repeatedClose.closedCount).toBe(0);
      expect(repeatedClose.closedAttemptIds).toEqual([]);

      // 8. Repeated completion on closed UNRESOLVED attempt:
      // Calling recordReadObservationOutcome with current claim fails closed because attempt.claimFence !== currentClaim.fence
      await expect(
        enrolledProviderOpService.recordReadObservationOutcome(currentClaim, {
          attemptId: orphanReadAttempt.id,
          outcome: 'CONFIRMED',
          eventType: 'PAYMENT_INTENT_OBSERVED',
          providerObjectId: 'pi_enrolled_123',
          amount: 10000,
          currency: 'usd',
          observedAt: new Date(),
          safeEvidence: {
            providerStatus: 'requires_confirmation',
            providerEventId: null,
            evidenceSource: 'AUTHORITATIVE_READ',
            linkage: {
              bookingIntentMatched: true,
              offerMatched: false,
              passengerSetMatched: false,
              itineraryMatched: false,
            },
          },
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('never invokes legacy unfenced cancellation on error when existing workflow is enrolled even if feature flag is false', async () => {
      process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = 'false';
      prismaFixture.takeoverClaim('wf-enrolled-1');

      await expect(
        enrolledService.createPayment(dto, idempotencyKey, userId, ipAddress),
      ).rejects.toThrow(ConflictException);

      expect(mockStripe.cancelPaymentIntent).not.toHaveBeenCalled();
    });
  });

  describe('getPaymentStatus', () => {
    it('returns payment and booking status when payment exists and user owns it', async () => {
      mockPrisma.payment.findUnique.mockResolvedValueOnce({
        id: 'pay-123',
        status: 'CREATED',
        amount: 5000,
        currency: 'usd',
        attemptNumber: 1,
        bookingIntent: {
          id: 'intent-123',
          userId: 'user-123',
          status: 'AWAITING_PAYMENT',
        },
      });

      const result = await service.getPaymentStatus('pay-123', 'user-123');

      expect(mockPrisma.payment.findUnique).toHaveBeenCalledWith({
        where: { id: 'pay-123' },
        include: { bookingIntent: true },
      });
      expect(result).toEqual({
        paymentId: 'pay-123',
        status: 'CREATED',
        amount: 5000,
        currency: 'usd',
        bookingIntentStatus: 'AWAITING_PAYMENT',
        attemptNumber: 1,
      });
    });

    it('maps a reserved payment to the public pending status', async () => {
      mockPrisma.payment.findUnique.mockResolvedValueOnce({
        id: 'pay-reserved',
        status: 'RESERVED',
        amount: 5000,
        currency: 'usd',
        attemptNumber: 1,
        bookingIntent: {
          id: 'intent-123',
          userId: 'user-123',
          status: 'AWAITING_PAYMENT',
        },
      });

      const result = await service.getPaymentStatus('pay-reserved', 'user-123');

      expect(result).toEqual({
        paymentId: 'pay-reserved',
        status: 'PENDING',
        amount: 5000,
        currency: 'usd',
        bookingIntentStatus: 'AWAITING_PAYMENT',
        attemptNumber: 1,
      });
    });

    it('throws NotFoundException when payment does not exist', async () => {
      mockPrisma.payment.findUnique.mockResolvedValueOnce(null);

      await expect(service.getPaymentStatus('non-existent', 'user-123')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException when payment belongs to a different user', async () => {
      mockPrisma.payment.findUnique.mockResolvedValueOnce({
        id: 'pay-123',
        status: 'CREATED',
        amount: 5000,
        currency: 'usd',
        attemptNumber: 1,
        bookingIntent: {
          id: 'intent-123',
          userId: 'other-user',
          status: 'AWAITING_PAYMENT',
        },
      });

      await expect(service.getPaymentStatus('pay-123', 'user-123')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });
});
