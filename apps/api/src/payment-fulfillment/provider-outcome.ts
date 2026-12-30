import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  ProviderAttemptStatus,
  ProviderOperationStatus,
  PaymentEventSource,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from './fulfillment-workflow.repository';
import {
  type NormalizedProviderOutcome,
  type OutcomeRecordResult,
  type SafeProviderEvidence,
} from './provider-operation.types';

export async function recordProviderOutcome(
  prisma: PrismaService,
  workflows: FulfillmentWorkflowRepository,
  claim: WorkflowClaim,
  input: {
    evidenceOnly?: boolean;
    attemptId: string;
    outcome: NormalizedProviderOutcome;
    eventType: string;
    providerObjectId: string | null;
    amount: number | null;
    currency: string | null;
    observedAt: Date;
    safeEvidence: SafeProviderEvidence | null;
  },
): Promise<OutcomeRecordResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(input.eventType)) {
    throw new BadRequestException('Provider event type must be a bounded code');
  }
  if (
    input.providerObjectId !== null &&
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(input.providerObjectId)
  ) {
    throw new BadRequestException('Provider object ID is invalid');
  }
  if (input.amount !== null && (!Number.isSafeInteger(input.amount) || input.amount < 0)) {
    throw new BadRequestException('Provider amount must be a non-negative integer in minor units');
  }
  if (input.currency !== null && !/^[A-Za-z]{3}$/.test(input.currency)) {
    throw new BadRequestException('Provider currency must be an ISO 4217 code');
  }
  if (!(input.observedAt instanceof Date) || !Number.isFinite(input.observedAt.getTime())) {
    throw new BadRequestException('Provider observation time is invalid');
  }
  if (
    input.safeEvidence !== null &&
    ((input.safeEvidence.providerStatus !== null &&
      !/^[A-Za-z0-9_.:-]{1,120}$/.test(input.safeEvidence.providerStatus)) ||
      (input.safeEvidence.providerEventId !== null &&
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(input.safeEvidence.providerEventId)))
  ) {
    throw new BadRequestException('Safe provider evidence contains an invalid status or event ID');
  }

  const appendEvidence = async (
    tx: Prisma.TransactionClient,
    advanceState: boolean,
  ): Promise<{ paymentEventId: bigint; stateAdvanced: boolean }> => {
    const workflow = await tx.fulfillmentWorkflow.findUnique({
      where: { id: claim.workflowId },
      select: { bookingIntentId: true, currentPaymentId: true, firstUncertainAt: true },
    });
    if (!workflow || workflow.bookingIntentId !== claim.bookingIntentId) {
      throw new ConflictException('Workflow claim does not match its booking intent');
    }
    const attempt = await tx.providerAttempt.findFirst({
      where: { id: input.attemptId, operation: { workflowId: claim.workflowId } },
      include: { operation: true },
    });
    if (!attempt || attempt.claimFence !== claim.fence) {
      throw new ConflictException('Provider attempt is outside the claim scope');
    }
    const paymentId = attempt.operation.paymentId ?? workflow.currentPaymentId;
    if (paymentId === null) {
      throw new ConflictException('Provider evidence requires a workflow payment');
    }
    const payment = await tx.payment.findUnique({ where: { id: paymentId } });
    if (
      !payment ||
      payment.bookingIntentId !== claim.bookingIntentId ||
      payment.fulfillmentWorkflowId !== claim.workflowId
    ) {
      throw new ConflictException('Provider evidence payment is outside the workflow scope');
    }
    if (
      input.providerObjectId !== null &&
      attempt.operation.providerObjectId !== null &&
      attempt.operation.providerObjectId !== input.providerObjectId
    ) {
      throw new ConflictException('Provider operation is already bound to another provider object');
    }
    if (
      input.providerObjectId !== null &&
      attempt.operation.provider === 'STRIPE' &&
      attempt.operation.purpose === 'PAYMENT_INTENT_CREATE' &&
      payment.stripePaymentIntentId !== null &&
      payment.stripePaymentIntentId !== input.providerObjectId
    ) {
      throw new ConflictException('Payment is already bound to another Stripe intent');
    }

    const evidenceSource = input.safeEvidence?.evidenceSource ?? null;
    const event = await tx.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType: input.eventType,
        previousStatus: payment.status,
        newStatus: payment.status,
        amount: null,
        source: evidenceSource === 'WEBHOOK' ? PaymentEventSource.WEBHOOK : PaymentEventSource.API,
        metadata: {
          providerStatus: input.safeEvidence?.providerStatus ?? null,
          providerEventId: input.safeEvidence?.providerEventId ?? null,
          providerObjectId: input.providerObjectId,
          amount: input.amount,
          currency: input.currency?.toLowerCase() ?? null,
          observedAt: input.observedAt.toISOString(),
        },
        providerOperationId: attempt.operation.id,
        providerAttemptId: attempt.id,
        provider: attempt.operation.provider,
        evidenceKind: evidenceSource,
        outcomeClass: input.outcome,
        bookingIntentMatched: input.safeEvidence?.linkage.bookingIntentMatched ?? null,
        offerMatched: input.safeEvidence?.linkage.offerMatched ?? null,
        passengerSetMatched: input.safeEvidence?.linkage.passengerSetMatched ?? null,
        itineraryMatched: input.safeEvidence?.linkage.itineraryMatched ?? null,
        createdBy: 'provider-operation-service',
      },
      select: { id: true },
    });

    if (!advanceState) {
      return { paymentEventId: event.id, stateAdvanced: false };
    }

    const terminalAttempt =
      attempt.status === ProviderAttemptStatus.CONFIRMED ||
      attempt.status === ProviderAttemptStatus.DEFINITIVE_FAILURE ||
      attempt.status === ProviderAttemptStatus.ABANDONED_BEFORE_DISPATCH;
    if (terminalAttempt) {
      return { paymentEventId: event.id, stateAdvanced: false };
    }
    const terminalOperation =
      attempt.operation.status === ProviderOperationStatus.CONFIRMED ||
      attempt.operation.status === ProviderOperationStatus.DEFINITIVE_FAILURE ||
      attempt.operation.status === ProviderOperationStatus.COMPENSATED;
    const uncertain = input.outcome === 'NONFINAL' || input.outcome === 'UNRESOLVED';
    const attemptStatus =
      input.outcome === 'CONFIRMED'
        ? ProviderAttemptStatus.CONFIRMED
        : input.outcome === 'DEFINITIVE_FAILURE'
          ? ProviderAttemptStatus.DEFINITIVE_FAILURE
          : input.outcome === 'NONFINAL'
            ? ProviderAttemptStatus.RESPONSE_RECEIVED
            : ProviderAttemptStatus.UNRESOLVED;
    const operationStatus =
      input.outcome === 'CONFIRMED'
        ? ProviderOperationStatus.CONFIRMED
        : input.outcome === 'DEFINITIVE_FAILURE'
          ? ProviderOperationStatus.DEFINITIVE_FAILURE
          : ProviderOperationStatus.UNRESOLVED;
    await tx.providerAttempt.update({
      where: { id: attempt.id },
      data: {
        status: attemptStatus,
        normalizedOutcome: input.outcome,
        providerObjectId: input.providerObjectId ?? undefined,
        completedAt: input.observedAt,
      },
    });
    if (!terminalOperation) {
      await tx.providerOperation.update({
        where: { id: attempt.operation.id },
        data: {
          status: operationStatus,
          providerObjectId: input.providerObjectId ?? undefined,
          lastOutcome: input.outcome,
          lastObservedAt: input.observedAt,
          firstUncertainAt:
            uncertain && attempt.operation.firstUncertainAt === null ? input.observedAt : undefined,
        },
      });
    }
    if (
      !terminalOperation &&
      attempt.operation.provider === 'STRIPE' &&
      attempt.operation.purpose === 'PAYMENT_INTENT_CREATE'
    ) {
      if (input.outcome === 'CONFIRMED') {
        if (input.providerObjectId === null) {
          throw new ConflictException(
            'Confirmed Stripe intent creation requires a provider object ID',
          );
        }
        if (payment.stripePaymentIntentId === null) {
          if (payment.status !== PaymentStatus.RESERVED) {
            throw new ConflictException('Stripe intent creation conflicts with the payment status');
          }
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              stripePaymentIntentId: input.providerObjectId,
              status: PaymentStatus.CREATED,
            },
          });
        } else if (
          payment.stripePaymentIntentId !== input.providerObjectId ||
          payment.status !== PaymentStatus.CREATED
        ) {
          throw new ConflictException('Stripe intent creation conflicts with the existing payment');
        }
      } else if (input.outcome === 'DEFINITIVE_FAILURE') {
        if (payment.stripePaymentIntentId !== null) {
          throw new ConflictException(
            'Definitive intent creation failure conflicts with an existing Stripe ID',
          );
        }
        if (payment.status === PaymentStatus.RESERVED) {
          await tx.payment.update({
            where: { id: payment.id },
            data: { status: PaymentStatus.FAILED },
          });
        } else if (payment.status !== PaymentStatus.FAILED) {
          throw new ConflictException(
            'Definitive intent creation failure conflicts with the payment status',
          );
        }
      }
    }
    if (!terminalOperation && uncertain && workflow.firstUncertainAt === null) {
      await tx.fulfillmentWorkflow.update({
        where: { id: claim.workflowId },
        data: { firstUncertainAt: input.observedAt },
      });
    }
    return { paymentEventId: event.id, stateAdvanced: true };
  };

  // A renewal error can leave the database lease valid even though the caller
  // has relinquished authority. Preserve the response without applying it.
  const result = input.evidenceOnly
    ? undefined
    : await workflows.runFencedTransaction(claim, (tx) => appendEvidence(tx, true));
  if (result?.kind === 'APPLIED') {
    return result.value.stateAdvanced
      ? { kind: 'ADVANCED', paymentEventId: result.value.paymentEventId }
      : { kind: 'EVIDENCE_ONLY', paymentEventId: result.value.paymentEventId };
  }
  const recorded = await prisma.$transaction((tx) => appendEvidence(tx, false));
  return { kind: 'EVIDENCE_ONLY', paymentEventId: recorded.paymentEventId };
}
