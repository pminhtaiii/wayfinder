import { ConflictException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Payment } from '@prisma/client';
import type { PrismaService } from '@/prisma/prisma.service';
import type {
  FulfillmentWorkflowRepository,
  WorkflowClaim,
} from './fulfillment-workflow.repository';
import type { ProviderOperationService } from './provider-operation.service';
import type { PaymentGatewayPort } from './ports';
import { mayOrder, recoveryMarginMs } from './confirmation/financial-evidence';

interface AuthorizationRecovery {
  payment: Payment;
  claim: WorkflowClaim;
  prisma: PrismaService;
  workflows: FulfillmentWorkflowRepository;
  operations: ProviderOperationService;
  gateway: PaymentGatewayPort;
  now: Date;
  bookingId: string | null;
}

export async function recoverAuthorization({
  payment,
  claim,
  prisma,
  workflows,
  operations,
  gateway,
  now,
  bookingId,
}: AuthorizationRecovery): Promise<{ bookingId: string; userId: string } | null> {
  const intentId = payment.stripePaymentIntentId;
  const margin = recoveryMarginMs();
  if (
    !intentId ||
    !payment.stripeCustomerId ||
    !margin ||
    !gateway.observePaymentIntent ||
    payment.fulfillmentWorkflowId !== claim.workflowId ||
    payment.bookingIntentId !== claim.bookingIntentId ||
    (payment.status !== 'CREATED' && payment.status !== 'AUTHORIZED')
  )
    return null;

  const operation = await prisma.providerOperation.findFirst({
    where: {
      workflowId: claim.workflowId,
      paymentId: payment.id,
      logicalSequence: payment.attemptNumber,
      provider: 'STRIPE',
      purpose: 'AUTHORIZATION',
      status: { in: ['PREPARED', 'UNRESOLVED', 'CONFIRMED'] },
    },
    select: { id: true, status: true, providerObjectId: true },
  });
  if (!operation || (operation.providerObjectId && operation.providerObjectId !== intentId))
    return null;

  const attempt =
    operation.status === 'CONFIRMED'
      ? null
      : await operations.prepareAttempt(claim, {
          operationId: operation.id,
          kind: 'RECONCILIATION',
          requestFingerprint:
            'sha256:' +
            createHash('sha256')
              .update(operation.id + ':authorization')
              .digest('hex'),
        });
  const hold = await gateway
    .observePaymentIntent(intentId, {
      operationId: operation.id,
      attemptId: attempt?.id,
      claimFence: claim.fence,
      beforeInvoke: async () => {
        const check = await workflows.runFencedTransaction(claim, async () => true);
        if (check.kind !== 'APPLIED') throw new ConflictException('Workflow ownership lost');
      },
    })
    .catch(() => null);
  const checkedAt = Math.max(now.getTime(), hold?.observedAt.getTime() ?? 0);
  const verified = hold?.outcome === 'CONFIRMED' && mayOrder(payment, hold, checkedAt, margin);
  if (attempt) {
    const recorded = await operations.recordOutcome(claim, {
      attemptId: attempt.id,
      outcome: verified ? 'CONFIRMED' : 'UNRESOLVED',
      eventType: 'authorization_reconciled',
      providerObjectId: intentId,
      amount: verified ? payment.amount : null,
      currency: verified ? payment.currency : null,
      observedAt: hold?.observedAt ?? now,
      safeEvidence: null,
    });
    if (recorded.kind !== 'ADVANCED') return null;
  }
  if (!verified) return null;

  const result = await workflows.runFencedTransaction(claim, async (tx) => {
    const live = new Date(checkedAt);
    const workflow = await tx.fulfillmentWorkflow.findFirst({
      where: {
        id: claim.workflowId,
        state: 'AUTHORIZING',
        currentPaymentId: payment.id,
        currentPayment: { status: payment.status, stripePaymentIntentId: intentId },
        operations: {
          none: {
            paymentId: payment.id,
            purpose: { in: ['ORDER_CREATE', 'CAPTURE'] },
            status: { not: 'NOT_STARTED' },
          },
        },
        bookingIntent: {
          status: 'AWAITING_PAYMENT',
          intentExpiresAt: { gt: live },
          OR: [{ offerExpiresAt: null }, { offerExpiresAt: { gt: live } }],
        },
      },
      select: {
        bookingIntent: {
          select: {
            userId: true,
            booking: { select: { id: true, paymentId: true, userId: true, status: true } },
          },
        },
      },
    });
    if (!workflow) return null;
    const { userId, booking } = workflow.bookingIntent;
    if (bookingId && booking?.id !== bookingId) return null;
    if (booking) {
      if (
        booking.userId !== userId ||
        booking.status !== 'PROCESSING' ||
        (booking.paymentId && booking.paymentId !== payment.id)
      )
        return null;
      return { bookingId: booking.id, userId };
    }

    // The workflow FK cannot point to a booking until the saga creates it.
    // Keep its proposed ID stable across crashes and same-key confirmation retries.
    const eventType = 'recovery_booking_reserved';
    const reservation = await tx.paymentEvent.findFirst({
      where: { paymentId: payment.id, eventType, source: 'API', createdBy: 'reconciliation' },
      select: { metadata: true },
    });
    if (reservation) {
      const data = reservation.metadata;
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        typeof data.bookingId !== 'string' ||
        !data.bookingId
      )
        return null;
      return { bookingId: data.bookingId, userId };
    }
    const proposedId = randomUUID();
    await tx.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType,
        previousStatus: payment.status,
        newStatus: payment.status,
        source: 'API',
        createdBy: 'reconciliation',
        metadata: { bookingId: proposedId },
      },
    });
    return { bookingId: proposedId, userId };
  });
  return result.kind === 'APPLIED' ? result.value : null;
}
