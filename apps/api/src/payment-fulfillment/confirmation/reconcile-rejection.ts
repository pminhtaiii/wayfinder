import { ConflictException } from '@nestjs/common';
import type { Payment } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { TransactionEventContext } from '@/domain-events';
import type {
  FulfillmentWorkflowRepository,
  WorkflowClaim,
} from '../fulfillment-workflow.repository';
import type { ProviderOperationService } from '../provider-operation.service';
import type { PortInvocationControl } from '../ports';
import { DefinitiveRejection } from '../ports/definitive-rejection';
import { linkedExpiry } from './financial-evidence';
import type { ConfirmationServices } from './types';

type Recovery = {
  claim: WorkflowClaim;
  actorId: string | null;
  payment: Payment;
  bookingId: string;
  services: ConfirmationServices;
  workflows: FulfillmentWorkflowRepository;
  journal: ProviderOperationService;
};

type Purpose = 'ORDER_CANCEL' | 'AUTHORIZATION_RELEASE';

async function verifyEffect(
  recovery: Recovery,
  purpose: Purpose,
  target: string,
): Promise<boolean> {
  const { services, workflows, journal, claim, payment } = recovery;
  const cancel = purpose === 'ORDER_CANCEL';
  const operation = await journal.getOrCreateOperation(claim, {
    purpose,
    provider: cancel ? 'DUFFEL' : 'STRIPE',
    logicalSequence: payment.attemptNumber,
    paymentId: payment.id,
  });
  const current = await services.prisma.providerOperation.findUniqueOrThrow({
    where: { id: operation.id },
  });
  if (
    current.paymentId !== payment.id ||
    (current.providerObjectId && current.providerObjectId !== target)
  )
    return false;
  if (current.status === 'CONFIRMED') return current.providerObjectId === target;
  if (current.status === 'DEFINITIVE_FAILURE' || current.status === 'COMPENSATED') return false;
  const dispatch = current.status === 'NOT_STARTED';
  const attempt = await journal.prepareAttempt(claim, {
    operationId: operation.id,
    kind: dispatch ? 'DISPATCH' : 'RECONCILIATION',
    requestFingerprint:
      'sha256:' +
      createHash('sha256')
        .update(operation.id + ':' + target)
        .digest('hex'),
  });
  const control: PortInvocationControl = {
    operationId: operation.id,
    attemptId: attempt.id,
    claimFence: claim.fence,
    idempotencyKey: operation.id,
    beforeInvoke: async () => {
      const check = await workflows.runFencedTransaction(claim, async (tx) =>
        tx.fulfillmentWorkflow.findFirstOrThrow({
          where: {
            id: claim.workflowId,
            currentPaymentId: payment.id,
            bookingId: recovery.bookingId,
            state: 'COMPENSATING',
          },
          select: { id: true },
        }),
      );
      if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
    },
  };
  let verified = false;
  let rejected = false;
  try {
    if (cancel) {
      if (dispatch) {
        const response = await services.fulfillmentGateway.cancelOrder(target, control);
        verified =
          response.success && response.orderId === target && response.status === 'CANCELLED';
      } else {
        const read = await services.fulfillmentGateway.observeOrderCancellation?.(target, control);
        verified =
          read?.outcome === 'CONFIRMED' &&
          read.confirmed &&
          read.orderId === target &&
          read.linkage.observedOrderId === target &&
          read.linkage.knownOrderMatched === true &&
          read.provenance.operationId === operation.id &&
          read.provenance.attemptId === attempt.id &&
          read.provenance.claimFence === claim.fence;
      }
    } else if (dispatch) {
      const response = await services.paymentGateway.voidHold(target, control);
      verified = response.success && response.intentId === target && response.status === 'canceled';
    } else {
      const read = await services.paymentGateway.observeRelease?.(target, control);
      verified =
        read?.outcome === 'CONFIRMED' &&
        read.voided &&
        read.intentId === target &&
        read.linkage.observedPaymentId === payment.id &&
        read.linkage.observedBookingIntentId === payment.bookingIntentId &&
        read.linkage.observedStripeCustomerId === payment.stripeCustomerId &&
        read.provenance.operationId === operation.id &&
        read.provenance.attemptId === attempt.id &&
        read.provenance.claimFence === claim.fence;
    }
  } catch (error: unknown) {
    rejected = error instanceof DefinitiveRejection && error.purpose === purpose;
  }
  const write = await journal.recordOutcome(claim, {
    attemptId: attempt.id,
    eventType: cancel ? 'supplier_cancellation_observed' : 'authorization_release_observed',
    outcome: verified ? 'CONFIRMED' : rejected ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
    providerObjectId: target,
    amount: null,
    currency: null,
    observedAt: new Date(),
    safeEvidence: null,
  });
  return verified && write.kind === 'ADVANCED';
}

export async function reconcileRejection(recovery: Recovery): Promise<boolean> {
  const { payment, services, claim, workflows, bookingId } = recovery;
  const intentId = payment.stripePaymentIntentId;
  if (
    !intentId ||
    payment.status !== 'AUTHORIZED' ||
    payment.fulfillmentWorkflowId !== claim.workflowId
  )
    return false;
  const legs = await services.prisma.providerOperation.findMany({
    where: { workflowId: claim.workflowId, paymentId: payment.id },
  });
  const order = legs.find((leg) => leg.purpose === 'ORDER_CREATE');
  const capture = legs.find((leg) => leg.purpose === 'CAPTURE');
  const release = legs.find((leg) => leg.purpose === 'AUTHORIZATION_RELEASE');
  const captureFailed = capture?.status === 'DEFINITIVE_FAILURE' && order?.status === 'CONFIRMED';
  if (!captureFailed && !(order?.status === 'DEFINITIVE_FAILURE' && !capture)) return false;
  if (!release || release.status === 'NOT_STARTED') {
    // A declined capture alone cannot establish whether the hold is still open.
    const hold = await services.paymentGateway
      .observePaymentIntent?.(intentId, {
        claimFence: claim.fence,
        beforeInvoke: async () => {
          const check = await workflows.runFencedTransaction(claim, async () => true);
          if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
        },
      })
      .catch(() => null);
    if (hold?.outcome !== 'CONFIRMED' || !linkedExpiry(payment, hold)) return false;
  }
  if (
    captureFailed &&
    (!order?.providerObjectId ||
      !(await verifyEffect(recovery, 'ORDER_CANCEL', order.providerObjectId)))
  )
    return false;
  if (!(await verifyEffect(recovery, 'AUTHORIZATION_RELEASE', intentId))) return false;
  let context: TransactionEventContext | undefined;
  const result = await workflows.runFencedTransaction(claim, async (tx) => {
    context = services.publisher?.createContext(tx) ?? { tx, events: [] };
    await tx.fulfillmentWorkflow.update({
      where: {
        id: claim.workflowId,
        state: 'COMPENSATING',
        currentPaymentId: payment.id,
        bookingId,
      },
      data: {
        state: 'DEFINITIVE_FAILURE',
        nextReconcileAt: null,
        currentCheckpoint: 'authorization_released',
      },
    });
    await tx.payment.update({
      where: { id: payment.id, status: 'AUTHORIZED', stripePaymentIntentId: intentId },
      data: { status: 'CANCELLED' },
    });
    await tx.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType: 'payment_cancelled',
        previousStatus: 'AUTHORIZED',
        newStatus: 'CANCELLED',
        source: 'API',
        createdBy: 'reconciliation',
      },
    });
    await tx.bookingIntent.update({
      where: { id: payment.bookingIntentId, status: { not: 'CONFIRMED' } },
      data: { status: 'CANCELLED' },
    });
    await services.bookingLifecycleService.updateToFailed(
      bookingId,
      captureFailed ? 'CAPTURE_FAILED' : 'SYSTEM_ERROR',
      undefined,
      undefined,
      undefined,
      tx,
      context,
    );
    await services.auditService.createLog(tx, {
      action: 'fulfillment_compensated',
      resourceType: 'FulfillmentWorkflow',
      resourceId: claim.workflowId,
      userId: recovery.actorId,
      metadata: { paymentId: payment.id, outcome: 'authorization_released' },
    });
  });
  if (result.kind !== 'APPLIED') return false;
  if (context?.events.length && services.publisher)
    await services.publisher.publish(context.events);
  return true;
}
