import { ConflictException } from '@nestjs/common';
import { DefinitiveRejection } from '../ports/definitive-rejection';
import { createHash } from 'node:crypto';
import type { FulfillmentWorkflowState, Prisma } from '@prisma/client';
import type {
  FulfillmentWorkflowRepository,
  WorkflowClaim,
} from '../fulfillment-workflow.repository';
import type { ProviderOperationService } from '../provider-operation.service';
import type { BookingConfirmation, ConfirmationServices } from './types';
import type { CreateOrderInput, PortInvocationControl } from '../ports';
import {
  linkedExpiry,
  mayCapture,
  mayOrder,
  nextCheck,
  paidInFull,
  recoveryMarginMs,
} from './financial-evidence';

export class EnrolledConfirmation {
  constructor(
    private readonly services: ConfirmationServices,
    private readonly workflows: FulfillmentWorkflowRepository,
    private readonly journal: ProviderOperationService,
    private readonly claim: WorkflowClaim,
    private readonly request: BookingConfirmation,
  ) {}

  async write(action: (tx: Prisma.TransactionClient) => Promise<void>) {
    const result = await this.workflows.runFencedTransaction(this.claim, action);
    if (result.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
  }

  async checkpoint(state?: FulfillmentWorkflowState) {
    const { payment, bookingId, userId } = this.request;
    const result = await this.workflows.runFencedTransaction(this.claim, async (tx) => {
      const workflow = await tx.fulfillmentWorkflow.findFirst({
        where: {
          id: this.claim.workflowId,
          currentPaymentId: payment.id,
          bookingIntent: { userId },
          state: { notIn: ['COMPLETED', 'DEFINITIVE_FAILURE'] },
        },
      });
      if (!workflow || (workflow.bookingId && workflow.bookingId !== bookingId)) {
        throw new ConflictException('Payment no longer owns this booking');
      }
      if (!state) return;
      const uncertain = state === 'SUPPLIER_UNCERTAIN' || state === 'CAPTURE_UNCERTAIN';
      const first = workflow.firstUncertainAt ?? new Date();
      await tx.fulfillmentWorkflow.update({
        where: { id: workflow.id },
        data: {
          state,
          bookingId,
          ...(uncertain
            ? {
                firstUncertainAt: first,
                nextReconcileAt: new Date(),
                escalatedAt: workflow.escalatedAt ?? nextCheck(first, Date.now(), 0).escalatedAt,
              }
            : { nextReconcileAt: null }),
        },
      });
    });
    if (result.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
  }

  async requireAuthorization(hasVerifiedOrder = false) {
    const { payment, control } = this.request;
    const operation = await this.services.prisma.providerOperation.findFirstOrThrow({
      where: { workflowId: this.claim.workflowId, paymentId: payment.id, purpose: 'AUTHORIZATION' },
    });
    const attempt =
      operation.status === 'CONFIRMED'
        ? null
        : await this.journal.prepareAttempt(this.claim, {
            operationId: operation.id,
            kind: 'RECONCILIATION',
            requestFingerprint:
              'sha256:' +
              createHash('sha256')
                .update(operation.id + ':authorization')
                .digest('hex'),
          });
    const hold = await this.services.paymentGateway
      .observePaymentIntent?.(payment.stripePaymentIntentId, {
        ...control,
        operationId: operation.id,
        attemptId: attempt?.id,
        claimFence: this.claim.fence,
      })
      .catch(() => null);
    const margin = recoveryMarginMs() ?? 0;
    const allowed =
      hold?.outcome === 'CONFIRMED' &&
      (hasVerifiedOrder
        ? mayCapture(payment, hold, Date.now())
        : mayOrder(payment, hold, Date.now(), margin));
    if (attempt) {
      const outcome = await this.journal.recordOutcome(this.claim, {
        attemptId: attempt.id,
        outcome: allowed ? 'CONFIRMED' : 'UNRESOLVED',
        eventType: 'authorization_observed',
        providerObjectId: payment.stripePaymentIntentId,
        amount: allowed ? payment.amount : null,
        currency: allowed ? payment.currency : null,
        observedAt: hold?.observedAt ?? new Date(),
        safeEvidence: null,
      });
      if (outcome.kind !== 'ADVANCED') throw new ConflictException('Workflow ownership lost');
    }
    const expiry = hold?.outcome === 'CONFIRMED' ? linkedExpiry(payment, hold) : null;
    if (expiry) {
      const authorizationExpiresAt = expiry.toISOString();
      await this.write(async (tx) => {
        await tx.paymentEvent.create({
          data: {
            paymentId: payment.id,
            eventType: 'authorization_expiry',
            previousStatus: payment.status,
            newStatus: payment.status,
            source: 'API',
            providerOperationId: operation.id,
            provider: 'STRIPE',
            createdBy: 'confirmation',
            metadata: { authorizationExpiresAt },
          },
        });
      });
    }
    if (!allowed) {
      if (
        hasVerifiedOrder &&
        hold?.outcome === 'DEFINITIVE_FAILURE' &&
        hold.rawStatus === 'canceled' &&
        hold.intentId === payment.stripePaymentIntentId &&
        hold.amount === payment.amount &&
        hold.currency?.toLowerCase() === payment.currency.toLowerCase() &&
        hold.linkage.observedPaymentId === payment.id &&
        hold.linkage.observedBookingIntentId === payment.bookingIntentId &&
        hold.linkage.observedStripeCustomerId === payment.stripeCustomerId
      ) {
        // A late linked order needs review. Expiry never authorizes another create or capture.
        await this.checkpoint('COMPENSATING');
      }
      throw new ConflictException('Authorization requires review');
    }
  }

  private async prepare(purpose: 'ORDER_CREATE' | 'CAPTURE') {
    const { payment, control } = this.request;
    const operation = await this.journal.getOrCreateOperation(this.claim, {
      paymentId: payment.id,
      purpose,
      provider: purpose === 'ORDER_CREATE' ? 'DUFFEL' : 'STRIPE',
      logicalSequence: payment.attemptNumber,
    });
    // A previous PREPARED attempt may already have reached the provider.
    const attempt = await this.journal.prepareAttempt(this.claim, {
      operationId: operation.id,
      kind: 'DISPATCH',
      bookingId: this.request.bookingId,
      requestFingerprint:
        'sha256:' +
        createHash('sha256')
          .update(JSON.stringify([operation.id, payment.id, payment.amount, payment.currency]))
          .digest('hex'),
    });
    const invocation: PortInvocationControl = {
      ...control,
      operationId: operation.id,
      attemptId: attempt.id,
      idempotencyKey: operation.id,
      claimFence: this.claim.fence,
    };
    const finish = async (id: string | null, error?: unknown) => {
      const rejected = error instanceof DefinitiveRejection && error.purpose === purpose;
      const capture = purpose === 'CAPTURE';
      const result = await this.journal.recordOutcome(this.claim, {
        attemptId: attempt.id,
        outcome: id ? 'CONFIRMED' : rejected ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
        eventType: capture ? 'capture_observed' : 'supplier_create_observed',
        providerObjectId: id,
        amount: capture && id ? payment.amount : null,
        currency: capture && id ? payment.currency : null,
        observedAt: new Date(),
        safeEvidence: null,
      });
      if (result.kind !== 'ADVANCED') throw new ConflictException('Workflow ownership lost');
      if (!id) {
        await this.checkpoint(
          rejected ? 'COMPENSATING' : capture ? 'CAPTURE_UNCERTAIN' : 'SUPPLIER_UNCERTAIN',
        );
        throw new ConflictException('Awaiting provider reconciliation');
      }
    };
    return { invocation, finish, key: operation.id };
  }

  async order(input: CreateOrderInput) {
    await this.requireAuthorization();
    const { invocation, finish, key } = await this.prepare('ORDER_CREATE');
    await this.checkpoint('SUPPLIER_UNCERTAIN');
    const result = await this.services.fulfillmentGateway
      .createOrder({ ...input, idempotencyKey: key }, invocation)
      .catch(async (error: unknown) => {
        await finish(null, error);
        throw error;
      });
    const valid = result && result.orderId && result.evidence.id === result.orderId;
    await finish(valid ? result.orderId : null);
    if (!valid) throw new ConflictException('Unverified supplier order');
    await this.checkpoint('SUPPLIER_CONFIRMED');
    return result;
  }

  async capture() {
    const { payment } = this.request;
    const order = await this.services.prisma.providerOperation.findFirst({
      where: {
        workflowId: this.claim.workflowId,
        paymentId: payment.id,
        purpose: 'ORDER_CREATE',
        status: 'CONFIRMED',
      },
    });
    const event = await this.services.prisma.paymentEvent.findFirst({
      where: { paymentId: payment.id, eventType: 'duffel_order_created' },
      orderBy: { createdAt: 'desc' },
    });
    const data = event?.metadata;
    if (
      !order?.providerObjectId ||
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      data.id !== order.providerObjectId
    )
      throw new ConflictException('Missing verified order');
    await this.requireAuthorization(true);
    const { invocation, finish, key } = await this.prepare('CAPTURE');
    await this.checkpoint('CAPTURE_UNCERTAIN');
    const captured = await this.services.paymentGateway
      .capturePayment(payment.stripePaymentIntentId, key, invocation)
      .catch(async (error: unknown) => {
        await finish(null, error);
        throw error;
      });
    const valid =
      captured &&
      captured.status === 'succeeded' &&
      paidInFull(payment, { ...captured, succeeded: captured.success });
    await finish(valid ? payment.stripePaymentIntentId : null);
  }
}
