import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  Prisma,
  ProviderAttemptKind,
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
  type ProviderAttemptRef,
  type OutcomeRecordResult,
  type SafeProviderEvidence,
  type RecordReadObservationOutcomeInput,
  READ_OBSERVATION_DISCRIMINATOR,
} from './provider-operation.types';
import { requireApplied } from './provider-fence';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedOutcome(value: string): value is NormalizedProviderOutcome {
  return (
    value === 'CONFIRMED' ||
    value === 'DEFINITIVE_FAILURE' ||
    value === 'NONFINAL' ||
    value === 'UNRESOLVED'
  );
}

export class ProviderReadObservations {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workflows: FulfillmentWorkflowRepository,
  ) {}

  async closeUnfinishedReadObservationAttempts(
    claim: WorkflowClaim,
    input: {
      operationId: string;
      closureStatus?: ProviderAttemptStatus;
    },
  ): Promise<{ closedCount: number; closedAttemptIds: string[] }> {
    const result = await this.workflows.runFencedTransaction(claim, async (tx) => {
      const workflow = await tx.fulfillmentWorkflow.findUnique({
        where: { id: claim.workflowId },
        select: { id: true, bookingIntentId: true },
      });
      if (!workflow || workflow.bookingIntentId !== claim.bookingIntentId) {
        throw new ConflictException('Workflow claim does not match its booking intent');
      }

      const operation = await tx.providerOperation.findFirst({
        where: { id: input.operationId, workflowId: claim.workflowId },
      });
      if (!operation) {
        throw new ConflictException('Provider operation is outside the workflow scope');
      }

      if (
        operation.provider !== 'STRIPE' ||
        operation.purpose !== 'PAYMENT_INTENT_CREATE' ||
        operation.status !== ProviderOperationStatus.CONFIRMED
      ) {
        throw new ConflictException(
          'Only a confirmed Stripe payment intent create operation can close unfinished read observations',
        );
      }

      const unfinishedAttempts = await tx.providerAttempt.findMany({
        where: { operationId: operation.id, status: ProviderAttemptStatus.PREPARED },
      });

      const readAttempts = unfinishedAttempts.filter(
        (att) =>
          att.status === ProviderAttemptStatus.PREPARED &&
          att.providerRequestId === READ_OBSERVATION_DISCRIMINATOR &&
          att.kind === ProviderAttemptKind.RECONCILIATION,
      );

      const targetStatus = input.closureStatus ?? ProviderAttemptStatus.UNRESOLVED;
      const closedAttemptIds: string[] = [];

      for (const att of readAttempts) {
        await tx.providerAttempt.update({
          where: { id: att.id },
          data: {
            status: targetStatus,
            completedAt: new Date(),
          },
        });
        closedAttemptIds.push(att.id);
      }

      return { closedCount: closedAttemptIds.length, closedAttemptIds };
    });

    return requireApplied(result);
  }

  async prepareReadObservationAttempt(
    claim: WorkflowClaim,
    input: {
      operationId: string;
      requestFingerprint: string;
    },
  ): Promise<ProviderAttemptRef> {
    if (!/^sha256:[A-Za-z0-9_-]{1,80}$/.test(input.requestFingerprint)) {
      throw new BadRequestException('Provider request fingerprint must be a bounded SHA-256 label');
    }
    const result = await this.workflows.runFencedTransaction(claim, async (tx) => {
      const workflow = await tx.fulfillmentWorkflow.findUnique({
        where: { id: claim.workflowId },
        select: { id: true, bookingIntentId: true, currentPaymentId: true },
      });
      if (!workflow || workflow.bookingIntentId !== claim.bookingIntentId) {
        throw new ConflictException('Workflow claim does not match its booking intent');
      }

      const operation = await tx.providerOperation.findFirst({
        where: { id: input.operationId, workflowId: claim.workflowId },
      });
      if (!operation) {
        throw new ConflictException('Provider operation is outside the workflow scope');
      }
      if (operation.paymentId === null) {
        throw new ConflictException(
          'Provider operation must be bound to a payment for read observation',
        );
      }
      if (workflow.currentPaymentId === null || operation.paymentId !== workflow.currentPaymentId) {
        throw new ConflictException(
          'Provider operation must be bound to the workflow current payment for read observation',
        );
      }
      const payment = await tx.payment.findUnique({
        where: { id: operation.paymentId },
        select: {
          bookingIntentId: true,
          fulfillmentWorkflowId: true,
          stripePaymentIntentId: true,
          attemptNumber: true,
        },
      });
      if (
        !payment ||
        payment.bookingIntentId !== claim.bookingIntentId ||
        payment.fulfillmentWorkflowId !== claim.workflowId
      ) {
        throw new ConflictException('Provider operation payment is outside the workflow scope');
      }
      if (operation.logicalSequence !== payment.attemptNumber) {
        throw new ConflictException(
          'Provider operation logical sequence must match linked payment attempt number',
        );
      }
      if (
        operation.providerObjectId === null ||
        payment.stripePaymentIntentId === null ||
        operation.providerObjectId !== payment.stripePaymentIntentId
      ) {
        throw new ConflictException(
          'Provider operation provider object ID must match the linked payment Stripe intent ID',
        );
      }

      if (
        operation.provider !== 'STRIPE' ||
        operation.purpose !== 'PAYMENT_INTENT_CREATE' ||
        operation.status !== ProviderOperationStatus.CONFIRMED
      ) {
        throw new ConflictException(
          'Read observation attempt requires a confirmed payment intent create operation',
        );
      }

      const attempt = await tx.providerAttempt.create({
        data: {
          operationId: operation.id,
          kind: ProviderAttemptKind.RECONCILIATION,
          status: ProviderAttemptStatus.PREPARED,
          claimFence: claim.fence,
          requestFingerprint: input.requestFingerprint,
          providerRequestId: READ_OBSERVATION_DISCRIMINATOR,
        },
      });

      return {
        id: attempt.id,
        operationId: attempt.operationId,
        kind: attempt.kind,
        claimFence: attempt.claimFence,
      };
    });
    return requireApplied(result);
  }

  async recordReadObservationOutcome(
    claim: WorkflowClaim,
    rawInput: unknown,
  ): Promise<OutcomeRecordResult> {
    if (!isRecord(rawInput)) {
      throw new BadRequestException('Read observation input must be an object');
    }
    const attemptId = typeof rawInput.attemptId === 'string' ? rawInput.attemptId : '';
    const rawOutcome = typeof rawInput.outcome === 'string' ? rawInput.outcome : '';
    if (!isAllowedOutcome(rawOutcome)) {
      throw new BadRequestException('Invalid normalized provider outcome');
    }
    const outcome: NormalizedProviderOutcome = rawOutcome;
    const eventType = typeof rawInput.eventType === 'string' ? rawInput.eventType : '';
    const providerObjectId =
      typeof rawInput.providerObjectId === 'string' ? rawInput.providerObjectId : null;
    const amount = typeof rawInput.amount === 'number' ? rawInput.amount : null;
    const currency = typeof rawInput.currency === 'string' ? rawInput.currency : null;
    const observedAt = rawInput.observedAt instanceof Date ? rawInput.observedAt : new Date(NaN);

    let validatedSafeEvidence: SafeProviderEvidence | null = null;
    if (rawInput.safeEvidence !== null && rawInput.safeEvidence !== undefined) {
      if (!isRecord(rawInput.safeEvidence)) {
        throw new BadRequestException('Safe provider evidence must be an object or null');
      }
      const se = rawInput.safeEvidence;
      if (se.evidenceSource !== 'AUTHORITATIVE_READ') {
        throw new BadRequestException(
          'Read observation evidence source must be AUTHORITATIVE_READ',
        );
      }
      const rawLinkage = se.linkage;
      if (
        !isRecord(rawLinkage) ||
        typeof rawLinkage.bookingIntentMatched !== 'boolean' ||
        typeof rawLinkage.offerMatched !== 'boolean' ||
        typeof rawLinkage.passengerSetMatched !== 'boolean' ||
        typeof rawLinkage.itineraryMatched !== 'boolean'
      ) {
        throw new BadRequestException('Safe provider evidence linkage fields must be booleans');
      }
      const providerStatus = typeof se.providerStatus === 'string' ? se.providerStatus : null;
      const providerEventId = typeof se.providerEventId === 'string' ? se.providerEventId : null;
      validatedSafeEvidence = {
        providerStatus,
        providerEventId,
        evidenceSource: 'AUTHORITATIVE_READ',
        linkage: {
          bookingIntentMatched: rawLinkage.bookingIntentMatched,
          offerMatched: rawLinkage.offerMatched,
          passengerSetMatched: rawLinkage.passengerSetMatched,
          itineraryMatched: rawLinkage.itineraryMatched,
        },
      };
    }
    const input: RecordReadObservationOutcomeInput = {
      attemptId,
      outcome,
      eventType,
      providerObjectId,
      amount,
      currency,
      observedAt,
      safeEvidence: validatedSafeEvidence,
    };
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
      throw new BadRequestException(
        'Provider amount must be a non-negative integer in minor units',
      );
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
      throw new BadRequestException(
        'Safe provider evidence contains an invalid status or event ID',
      );
    }

    const appendEvidence = async (
      tx: Prisma.TransactionClient,
      advanceState: boolean,
    ): Promise<{ paymentEventId: bigint; stateAdvanced: boolean }> => {
      const workflow = await tx.fulfillmentWorkflow.findUnique({
        where: { id: claim.workflowId },
        select: { bookingIntentId: true, currentPaymentId: true },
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
      if (attempt.kind !== ProviderAttemptKind.RECONCILIATION) {
        throw new ConflictException('Read observation attempt must be reconciliation kind');
      }
      if (attempt.providerRequestId !== READ_OBSERVATION_DISCRIMINATOR) {
        throw new ConflictException(
          'Read observation completion requires a valid read-observation attempt marker',
        );
      }
      if (
        attempt.operation.provider !== 'STRIPE' ||
        attempt.operation.purpose !== 'PAYMENT_INTENT_CREATE' ||
        attempt.operation.status !== ProviderOperationStatus.CONFIRMED
      ) {
        throw new ConflictException(
          'Read observation attempt operation must be confirmed payment intent create',
        );
      }

      if (attempt.operation.paymentId === null) {
        throw new ConflictException(
          'Provider operation must be bound to a payment for read observation',
        );
      }
      if (
        workflow.currentPaymentId === null ||
        attempt.operation.paymentId !== workflow.currentPaymentId
      ) {
        throw new ConflictException(
          'Provider operation must be bound to the workflow current payment for read observation',
        );
      }
      const payment = await tx.payment.findUnique({ where: { id: attempt.operation.paymentId } });
      if (
        !payment ||
        payment.bookingIntentId !== claim.bookingIntentId ||
        payment.fulfillmentWorkflowId !== claim.workflowId
      ) {
        throw new ConflictException('Provider evidence payment is outside the workflow scope');
      }
      if (attempt.operation.logicalSequence !== payment.attemptNumber) {
        throw new ConflictException(
          'Provider operation logical sequence must match linked payment attempt number',
        );
      }
      if (
        attempt.operation.providerObjectId === null ||
        payment.stripePaymentIntentId === null ||
        attempt.operation.providerObjectId !== payment.stripePaymentIntentId
      ) {
        throw new ConflictException(
          'Provider operation and payment must have matching non-null Stripe intent IDs',
        );
      }
      if (
        input.providerObjectId === null ||
        input.providerObjectId !== attempt.operation.providerObjectId
      ) {
        throw new ConflictException(
          'Provider object ID does not match the canonical operation and payment provider object',
        );
      }

      const evidenceSource = input.safeEvidence?.evidenceSource ?? null;
      const event = await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          eventType: input.eventType,
          previousStatus: payment.status,
          newStatus: payment.status,
          amount: null,
          source:
            evidenceSource === 'WEBHOOK' ? PaymentEventSource.WEBHOOK : PaymentEventSource.API,
          metadata: {
            readObservation: true,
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

      const attemptStatus =
        input.outcome === 'CONFIRMED'
          ? ProviderAttemptStatus.CONFIRMED
          : input.outcome === 'DEFINITIVE_FAILURE'
            ? ProviderAttemptStatus.DEFINITIVE_FAILURE
            : input.outcome === 'NONFINAL'
              ? ProviderAttemptStatus.RESPONSE_RECEIVED
              : ProviderAttemptStatus.UNRESOLVED;

      await tx.providerAttempt.update({
        where: { id: attempt.id },
        data: {
          status: attemptStatus,
          normalizedOutcome: input.outcome,
          providerObjectId: input.providerObjectId ?? undefined,
          completedAt: input.observedAt,
        },
      });

      return { paymentEventId: event.id, stateAdvanced: true };
    };

    const result = await this.workflows.runFencedTransaction(claim, (tx) =>
      appendEvidence(tx, true),
    );
    if (result.kind === 'APPLIED') {
      return result.value.stateAdvanced
        ? { kind: 'ADVANCED', paymentEventId: result.value.paymentEventId }
        : { kind: 'EVIDENCE_ONLY', paymentEventId: result.value.paymentEventId };
    }
    const recorded = await this.prisma.$transaction((tx) => appendEvidence(tx, false));
    return { kind: 'EVIDENCE_ONLY', paymentEventId: recorded.paymentEventId };
  }
}
