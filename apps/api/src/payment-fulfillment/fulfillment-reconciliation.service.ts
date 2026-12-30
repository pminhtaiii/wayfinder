import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { recoveryClock } from './recovery-clock';
import { createHash } from 'node:crypto';
import { Prisma, type Payment } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/audit/audit.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from './fulfillment-workflow.repository';
import { ProviderOperationService } from './provider-operation.service';
import { nextCheck, paidInFull, recoveryMarginMs } from './confirmation/financial-evidence';
import {
  PAYMENT_GATEWAY_PORT,
  FULFILLMENT_GATEWAY_PORT,
  type PaymentGatewayPort,
  type FulfillmentGatewayPort,
} from './ports';
import { readLinkedOrder } from './supplier-reconciliation';
import { recoverAuthorization } from './authorization-recovery';
import { PaymentFulfillmentSaga } from './payment-fulfillment.saga';

const active: Prisma.FulfillmentWorkflowWhereInput = {
  firstUncertainAt: { not: null },
  state: { notIn: ['COMPLETED', 'DEFINITIVE_FAILURE'] },
};
const recoverable: Prisma.FulfillmentWorkflowWhereInput = {
  state: active.state,
  OR: [
    { firstUncertainAt: { not: null } },
    {
      currentPayment: {
        providerOperations: {
          some: { purpose: { in: ['ORDER_CREATE', 'CAPTURE'] }, status: 'PREPARED' },
        },
      },
    },
  ],
};
const expiryEvents = {
  where: { eventType: 'authorization_expiry', source: 'API', provider: 'STRIPE' },
  select: { metadata: true },
  orderBy: { id: 'desc' },
  take: 1,
} as const;

function expiryOf(
  payment: { paymentEvents: { metadata: Prisma.JsonValue }[] } | null,
): Date | null {
  const data = payment?.paymentEvents[0]?.metadata;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const expiry = data.authorizationExpiresAt;
  if (typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry))) return null;
  return new Date(expiry);
}

function present<T extends { currentPayment: Parameters<typeof expiryOf>[0] }>(row: T) {
  const { currentPayment, ...summary } = row;
  return {
    ...summary,
    authorizationExpiresAt: expiryOf(currentPayment),
    recoveryMarginMs: recoveryMarginMs(),
  };
}

const projection = {
  currentPayment: { select: { paymentEvents: expiryEvents } },
  id: true,
  state: true,
  firstUncertainAt: true,
  escalatedAt: true,
  lastReconciledAt: true,
  nextReconcileAt: true,
} as const;

@Injectable()
export class FulfillmentReconciliationService {
  private sweeping = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly workflows: FulfillmentWorkflowRepository,
    private readonly operations: ProviderOperationService,
    private readonly audit: AuditService,
    private readonly saga: PaymentFulfillmentSaga,
    @Inject(PAYMENT_GATEWAY_PORT) private readonly gateway: PaymentGatewayPort,
    @Inject(FULFILLMENT_GATEWAY_PORT) private readonly supplier: FulfillmentGatewayPort,
  ) {}

  now(): Date {
    return recoveryClock.now();
  }

  async list() {
    const rows = await this.prisma.fulfillmentWorkflow.findMany({
      where: active,
      select: projection,
      orderBy: { firstUncertainAt: 'asc' },
      take: 100,
    });
    return rows.map(present);
  }

  async detail(id: string) {
    const result = await this.prisma.fulfillmentWorkflow.findUnique({
      where: { id },
      select: {
        ...projection,
        operations: { select: { purpose: true, status: true, lastObservedAt: true } },
      },
    });
    if (!result) throw new NotFoundException();
    return present(result);
  }

  async nextRecoveryJob() {
    return this.prisma.fulfillmentWorkflow.findFirst({
      where: recoverable,
      orderBy: [{ nextReconcileAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      select: { id: true, nextReconcileAt: true },
    });
  }

  @Interval('fulfillment-reconciliation', 5000)
  async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const due = await this.prisma.fulfillmentWorkflow.findMany({
        where: {
          AND: [recoverable],
          OR: [{ nextReconcileAt: null }, { nextReconcileAt: { lte: this.now() } }],
        },
        orderBy: { nextReconcileAt: 'asc' },
        select: { id: true },
        take: 10,
      });
      let failed = 0;
      for (const item of due) {
        try {
          await this.inspect(item.id);
        } catch {
          // Leave the item due and keep provider details out of scheduler logs.
          failed++;
        }
      }
      if (failed) throw new Error(`${failed} reconciliation${failed === 1 ? '' : 's'} failed`);
    } finally {
      this.sweeping = false;
    }
  }

  async inspect(id: string, actorId: string | null = null) {
    const candidate = await this.prisma.fulfillmentWorkflow.findUnique({
      where: { id },
      select: { bookingIntentId: true, state: true },
    });
    if (!candidate) throw new NotFoundException();
    if (candidate.state === 'COMPLETED' || candidate.state === 'DEFINITIVE_FAILURE') {
      if (actorId) {
        await this.audit.createLog(this.prisma, {
          userId: actorId,
          action: 'fulfillment_reconcile',
          resourceType: 'FulfillmentWorkflow',
          resourceId: id,
          metadata: { outcome: 'resolved', state: candidate.state },
        });
      }
      return { outcome: 'resolved' };
    }
    const claim = await this.workflows.acquireClaim(candidate.bookingIntentId, {
      kind: actorId ? 'OPERATOR' : 'RECOVERY',
      actorId,
    });
    if (!claim) {
      if (actorId) {
        await this.audit.createLog(this.prisma, {
          userId: actorId,
          action: 'fulfillment_reconcile',
          resourceType: 'FulfillmentWorkflow',
          resourceId: id,
          metadata: { outcome: 'busy', state: candidate.state },
        });
      }
      return { outcome: 'busy' };
    }
    let released = false;
    try {
      const row = await this.prisma.fulfillmentWorkflow.findFirst({
        where: { ...recoverable, id, ownerToken: claim.ownerToken, fence: claim.fence },
        include: { currentPayment: { include: { paymentEvents: expiryEvents } } },
      });
      if (!row?.currentPayment) return { outcome: 'inactive' };
      const payment = row.currentPayment;
      const operation = await this.prisma.providerOperation.findFirst({
        where: {
          workflowId: id,
          paymentId: payment.id,
          purpose: { in: ['CAPTURE', 'ORDER_CREATE'] },
          status: { in: ['PREPARED', 'UNRESOLVED'] },
        },
        include: {
          attempts: {
            where: { kind: 'DISPATCH' },
            select: { startedAt: true },
            orderBy: { startedAt: 'asc' },
            take: 1,
          },
        },
      });
      const first = row.firstUncertainAt ?? operation?.attempts[0]?.startedAt;
      if (!first) return { outcome: 'inactive' };
      if (!row.firstUncertainAt) {
        const repaired = await this.workflows.runFencedTransaction(claim, async (tx) =>
          tx.fulfillmentWorkflow.update({
            where: { id, firstUncertainAt: null, currentPaymentId: payment.id },
            data: { firstUncertainAt: first },
          }),
        );
        if (repaired.kind !== 'APPLIED') return { outcome: 'ownership-lost' };
      }
      const confirmed =
        operation?.purpose === 'CAPTURE' && (await this.checkCapture(claim, payment, operation.id));
      const observedOrder =
        operation?.purpose === 'ORDER_CREATE'
          ? await this.checkSupplier(claim, payment, operation.id)
          : null;
      const legs =
        payment.status === 'AUTHORIZED' || payment.status === 'CREATED'
          ? await this.prisma.providerOperation.findMany({
              where: {
                workflowId: id,
                paymentId: payment.id,
                purpose: { in: ['ORDER_CREATE', 'CAPTURE'] },
              },
              select: { id: true, purpose: true, providerObjectId: true, status: true },
            })
          : [];
      // A crash after allocating an operation but before preparing the dispatch
      // leaves no provider side effect. The saga can reuse that operation.
      const dispatched = legs.filter((leg) => leg.status !== 'NOT_STARTED');
      const capture = dispatched.find((leg) => leg.purpose === 'CAPTURE');
      const supplier = dispatched.find((leg) => leg.purpose === 'ORDER_CREATE');
      // A terminal journal entry may have committed immediately before a crash.
      // Recover the checkpoint without repeating the financial operation.
      const rejected =
        (supplier?.status === 'DEFINITIVE_FAILURE' && !capture) ||
        (capture?.status === 'DEFINITIVE_FAILURE' && supplier?.status === 'CONFIRMED');
      const compensating = rejected || row.state === 'COMPENSATING';
      const order =
        observedOrder ??
        (row.bookingId &&
        !compensating &&
        (!capture || capture.status === 'CONFIRMED') &&
        supplier?.status === 'CONFIRMED' &&
        supplier.providerObjectId
          ? await this.recoverOrderEvidence(claim, payment, supplier.id, supplier.providerObjectId)
          : null);
      const outcome = confirmed ? 'capture-verified' : order ? 'order-verified' : 'pending';
      const now = this.now();
      const elapsed = now.getTime() - first.getTime();
      const schedule = nextCheck(
        first,
        now.getTime(),
        1 + Math.floor(Math.log2(1 + Math.max(0, elapsed) / 1000)),
        expiryOf(payment),
        recoveryMarginMs() ?? 0,
      );
      const write = await this.workflows.runFencedTransaction(claim, async (tx) => {
        if (order) {
          const existing = await tx.paymentEvent.findFirst({
            where: { paymentId: payment.id, eventType: 'duffel_order_created' },
          });
          if (!existing) {
            await tx.paymentEvent.create({
              data: {
                paymentId: payment.id,
                eventType: 'duffel_order_created',
                previousStatus: payment.status,
                newStatus: payment.status,
                source: 'API',
                createdBy: 'reconciliation',
                metadata: {
                  id: order.id,
                  bookingReference: order.bookingReference ?? order.booking_reference ?? null,
                },
              },
            });
          }
        }
        await tx.fulfillmentWorkflow.update({
          where: { id },
          data: {
            lastReconciledAt: now,
            nextReconcileAt: observedOrder ? now : schedule.nextReconcileAt,
            escalatedAt: row.escalatedAt ?? schedule.escalatedAt,
            ...(confirmed ? { currentCheckpoint: 'captured' } : {}),
            ...(rejected ? { state: 'COMPENSATING' as const } : {}),
            ...(order && !compensating && !capture
              ? { currentCheckpoint: 'duffel_order_created', state: 'SUPPLIER_CONFIRMED' as const }
              : {}),
          },
        });
        await this.audit.createLog(tx, {
          userId: actorId,
          action: 'fulfillment_reconcile',
          resourceType: 'FulfillmentWorkflow',
          resourceId: id,
          metadata: { outcome, operationId: operation?.id, state: row.state },
        });
      });
      if (write.kind !== 'APPLIED') return { outcome: 'ownership-lost' };
      // The saga rechecks the operation records and authorization under its own claim.
      if (
        row.state === 'AUTHORIZING' &&
        !dispatched.length &&
        (payment.status === 'CREATED' || payment.status === 'AUTHORIZED')
      ) {
        const resume = await recoverAuthorization({
          payment,
          claim,
          now,
          bookingId: row.bookingId,
          prisma: this.prisma,
          workflows: this.workflows,
          operations: this.operations,
          gateway: this.gateway,
        });
        if (!resume) return { outcome: 'pending' };
        released = await this.workflows.releaseClaim(claim);
        if (!released) return { outcome: 'ownership-lost' };
        await this.saga.confirmPayment(
          { bookingId: resume.bookingId, paymentId: payment.id },
          'resume:' + id + ':' + payment.id,
          resume.userId,
        );
        return { outcome: 'authorization-verified' };
      }
      if (row.bookingId && payment.status === 'AUTHORIZED') {
        if (compensating) {
          const resolved = await this.saga.reconcileRejection(
            claim,
            payment,
            row.bookingId,
            actorId,
          );
          return { outcome: resolved ? 'resolved' : 'pending' };
        }
        if (
          !observedOrder &&
          supplier?.status === 'CONFIRMED' &&
          supplier.providerObjectId &&
          ((!capture && (order || row.state === 'SUPPLIER_CONFIRMED')) ||
            (capture?.status === 'CONFIRMED' &&
              capture.providerObjectId &&
              capture.providerObjectId === payment.stripePaymentIntentId))
        ) {
          const intent = await this.prisma.bookingIntent.findUniqueOrThrow({
            where: { id: payment.bookingIntentId },
            select: { userId: true },
          });
          released = await this.workflows.releaseClaim(claim);
          if (!released) return { outcome: 'ownership-lost' };
          try {
            await this.saga.confirmPayment(
              { bookingId: row.bookingId, paymentId: payment.id },
              'resume:' + id + ':' + payment.id,
              intent.userId,
            );
          } catch (error) {
            // A late order with a cancelled hold deliberately stops capture.
            // Only acknowledge the handoff after verifying the committed state.
            if (
              !(error instanceof ConflictException) ||
              error.message !== 'Authorization requires review'
            )
              throw error;
            const handedOff = await this.prisma.fulfillmentWorkflow.findFirst({
              where: {
                id,
                currentPaymentId: payment.id,
                bookingId: row.bookingId,
                state: 'COMPENSATING',
              },
              select: { id: true },
            });
            if (!handedOff) throw error;
            return { outcome: 'pending' };
          }
        }
      }
      return { outcome };
    } finally {
      if (!released) await this.workflows.releaseClaim(claim);
    }
  }

  private async recoverOrderEvidence(
    claim: WorkflowClaim,
    payment: Payment,
    operationId: string,
    orderId: string,
  ) {
    const event = await this.prisma.paymentEvent.findFirst({
      where: { paymentId: payment.id, eventType: 'duffel_order_created' },
      orderBy: { createdAt: 'desc' },
    });
    if (event) {
      const data = event.metadata;
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.id !== orderId)
        throw new ConflictException('Conflicting supplier order evidence');
      return { id: orderId, bookingReference: null, booking_reference: null };
    }
    const attempt = await this.prisma.providerAttempt.findFirst({
      where: { operationId, normalizedOutcome: 'CONFIRMED', providerObjectId: orderId },
      select: { id: true },
    });
    if (!attempt) throw new ConflictException('Missing confirmed order attempt');
    const order = await readLinkedOrder(this.supplier, this.prisma, payment, {
      operationId,
      attemptId: attempt.id,
      claimFence: claim.fence,
      beforeInvoke: async () => {
        const check = await this.workflows.runFencedTransaction(claim, async () => true);
        if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
      },
    });
    if (order?.id !== orderId) throw new ConflictException('Missing linked order evidence');
    return order;
  }

  private async checkSupplier(claim: WorkflowClaim, payment: Payment, operationId: string) {
    const attempt = await this.operations.prepareAttempt(claim, {
      operationId,
      kind: 'RECONCILIATION',
      requestFingerprint:
        'sha256:' +
        createHash('sha256')
          .update(operationId + ':discover')
          .digest('hex'),
    });
    const result = await readLinkedOrder(this.supplier, this.prisma, payment, {
      operationId,
      attemptId: attempt.id,
      claimFence: claim.fence,
      beforeInvoke: async () => {
        const check = await this.workflows.runFencedTransaction(claim, async () => true);
        if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
      },
    }).catch(() => null);
    const recorded = await this.operations.recordOutcome(claim, {
      attemptId: attempt.id,
      outcome: result ? 'CONFIRMED' : 'UNRESOLVED',
      eventType: 'supplier_reconciled',
      providerObjectId: result?.id ?? null,
      amount: null,
      currency: null,
      observedAt: this.now(),
      safeEvidence: null,
    });
    return recorded.kind === 'ADVANCED' ? result : null;
  }

  private async checkCapture(claim: WorkflowClaim, payment: Payment, operationId: string) {
    const intent = payment.stripePaymentIntentId;
    if (!intent || !this.gateway.observeCapture) return false;
    const attempt = await this.operations.prepareAttempt(claim, {
      operationId,
      kind: 'RECONCILIATION',
      requestFingerprint:
        'sha256:' +
        createHash('sha256')
          .update(operationId + ':retrieve')
          .digest('hex'),
    });
    const observation = await this.gateway
      .observeCapture(intent, operationId, {
        operationId,
        attemptId: attempt.id,
        claimFence: claim.fence,
        beforeInvoke: async () => {
          const check = await this.workflows.runFencedTransaction(claim, async () => true);
          if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
        },
      })
      .catch(() => null);
    const verified =
      observation?.outcome === 'CONFIRMED' &&
      paidInFull(payment, observation) &&
      observation.linkage.observedPaymentId === payment.id &&
      observation.linkage.observedBookingIntentId === payment.bookingIntentId &&
      observation.linkage.observedStripeCustomerId === payment.stripeCustomerId;
    const recorded = await this.operations.recordOutcome(claim, {
      attemptId: attempt.id,
      outcome: verified ? 'CONFIRMED' : 'UNRESOLVED',
      eventType: 'capture_reconciled',
      providerObjectId: intent,
      amount: verified ? payment.amount : null,
      currency: verified ? payment.currency : null,
      observedAt: observation?.observedAt ?? this.now(),
      safeEvidence: null,
    });
    return verified && recorded.kind === 'ADVANCED';
  }
}
