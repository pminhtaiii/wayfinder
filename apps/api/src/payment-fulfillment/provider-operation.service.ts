import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  ProviderKind as PrismaProviderKind,
  ProviderOperationPurpose as PrismaProviderOperationPurpose,
  ProviderAttemptKind,
  ProviderAttemptStatus,
  ProviderOperationStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from './fulfillment-workflow.repository';
import {
  type ProviderName,
  type ProviderOperationPurpose,
  type NormalizedProviderOutcome,
  type ProviderOperationRef,
  type ProviderAttemptRef,
  type OutcomeRecordResult,
  type SafeProviderEvidence,
  type RecordReadObservationOutcomeInput,
} from './provider-operation.types';
import { requireApplied } from './provider-fence';
import { ProviderReadObservations } from './provider-read-observations';
import { recordProviderOutcome } from './provider-outcome';

export * from './provider-operation.types';

type OperationRecord = {
  id: string;
  workflowId: string;
  paymentId: string | null;
  provider: PrismaProviderKind;
  purpose: PrismaProviderOperationPurpose;
  logicalSequence: number;
  status: ProviderOperationStatus;
};

type OperationInput = Pick<
  ProviderOperationRef,
  'provider' | 'purpose' | 'logicalSequence' | 'paymentId'
>;
type AttemptInput = {
  operationId: string;
  kind: 'DISPATCH' | 'RECONCILIATION';
  requestFingerprint: string;
  bookingId?: string;
};

function validateFingerprint(fingerprint: string): void {
  if (!/^sha256:[A-Za-z0-9_-]{1,80}$/.test(fingerprint)) {
    throw new BadRequestException('Provider request fingerprint must be a bounded SHA-256 label');
  }
}

async function requireScopedPayment(
  tx: Prisma.TransactionClient,
  claim: WorkflowClaim,
  paymentId: string | null,
): Promise<void> {
  if (paymentId === null) return;
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { bookingIntentId: true, fulfillmentWorkflowId: true },
  });
  if (
    !payment ||
    payment.bookingIntentId !== claim.bookingIntentId ||
    payment.fulfillmentWorkflowId !== claim.workflowId
  ) {
    throw new ConflictException('Provider operation payment is outside the workflow scope');
  }
}

function toOperationRef(operation: OperationRecord): ProviderOperationRef {
  return {
    id: operation.id,
    workflowId: operation.workflowId,
    paymentId: operation.paymentId,
    provider: operation.provider,
    purpose: operation.purpose,
    logicalSequence: operation.logicalSequence,
  };
}

function reservationCurrency(currency: string): string {
  if (!/^[A-Za-z]{3}$/.test(currency)) {
    throw new BadRequestException('Payment reservation currency must be an ISO 4217 code');
  }
  return currency.toLowerCase();
}

function validateReservationInput(input: {
  attemptNumber: number;
  amount: number;
  currency: string;
  stripeCustomerId: string | null;
}): string {
  if (input.attemptNumber !== 1 && input.attemptNumber !== 2) {
    throw new BadRequestException('Payment reservation attempt number must be 1 or 2');
  }
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    throw new BadRequestException(
      'Payment reservation amount must be a positive integer in minor units',
    );
  }
  if (input.stripeCustomerId !== null && !/^cus_[A-Za-z0-9]+$/.test(input.stripeCustomerId)) {
    throw new BadRequestException('Payment reservation Stripe customer ID is invalid');
  }
  return reservationCurrency(input.currency);
}

@Injectable()
export class ProviderOperationService {
  private readonly observations: ProviderReadObservations;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workflows: FulfillmentWorkflowRepository,
  ) {
    this.observations = new ProviderReadObservations(prisma, workflows);
  }

  async reservePaymentAndIntentCreate(
    claim: WorkflowClaim,
    input: {
      idempotencyKeyId: string;
      attemptNumber: number;
      amount: number;
      currency: string;
      stripeCustomerId: string | null;
    },
    bindNewPayment?: (tx: Prisma.TransactionClient, paymentId: string) => Promise<void>,
    prepareNewIntent?: (paymentId: string) => string,
  ): Promise<{
    paymentId: string;
    operation: ProviderOperationRef;
    preparedAttempt?: ProviderAttemptRef;
  }> {
    const currency = validateReservationInput(input);
    const result = await this.workflows.runFencedTransaction(claim, async (tx) => {
      const workflow = await tx.fulfillmentWorkflow.findUnique({
        where: { id: claim.workflowId },
      });
      if (!workflow || workflow.bookingIntentId !== claim.bookingIntentId) {
        throw new ConflictException('Workflow claim does not match its booking intent');
      }

      const bookingIntent = await tx.bookingIntent.findUnique({
        where: { id: claim.bookingIntentId },
        select: { userId: true },
      });
      if (!bookingIntent) {
        throw new ConflictException('Workflow booking intent no longer exists');
      }
      const idempotencyKey = await tx.idempotencyKey.findUnique({
        where: { id: input.idempotencyKeyId },
        select: { customerId: true },
      });
      if (!idempotencyKey || idempotencyKey.customerId !== bookingIntent.userId) {
        throw new ConflictException(
          'Payment idempotency key does not belong to the workflow owner',
        );
      }

      const priorPaymentForKey = await tx.payment.findFirst({
        where: { idempotencyKeyId: input.idempotencyKeyId },
        select: {
          id: true,
          bookingIntentId: true,
          fulfillmentWorkflowId: true,
          attemptNumber: true,
        },
      });
      if (
        priorPaymentForKey &&
        (priorPaymentForKey.bookingIntentId !== claim.bookingIntentId ||
          priorPaymentForKey.fulfillmentWorkflowId !== claim.workflowId ||
          priorPaymentForKey.attemptNumber !== input.attemptNumber ||
          priorPaymentForKey.id !== workflow.currentPaymentId)
      ) {
        throw new ConflictException(
          'Payment idempotency key is already bound to another reservation',
        );
      }

      if (workflow.currentPaymentId !== null) {
        const existingPayment = await tx.payment.findUnique({
          where: { id: workflow.currentPaymentId },
        });
        if (
          !existingPayment ||
          existingPayment.bookingIntentId !== claim.bookingIntentId ||
          existingPayment.fulfillmentWorkflowId !== claim.workflowId
        ) {
          throw new ConflictException('Current payment is outside the workflow scope');
        }
        if (existingPayment.attemptNumber === input.attemptNumber) {
          if (
            existingPayment.amount !== input.amount ||
            existingPayment.currency.toLowerCase() !== currency ||
            existingPayment.stripeCustomerId !== input.stripeCustomerId
          ) {
            throw new ConflictException('Payment reservation terms are immutable');
          }

          const operation = await this.getOrCreateOperationInTransaction(
            tx,
            claim.workflowId,
            'STRIPE',
            'PAYMENT_INTENT_CREATE',
            input.attemptNumber,
            existingPayment.id,
          );
          return { paymentId: existingPayment.id, operation: toOperationRef(operation) };
        }

        const previousIntentOperation = await tx.providerOperation.findUnique({
          where: {
            workflowId_provider_purpose_logicalSequence: {
              workflowId: claim.workflowId,
              provider: 'STRIPE',
              purpose: 'PAYMENT_INTENT_CREATE',
              logicalSequence: existingPayment.attemptNumber,
            },
          },
          select: { paymentId: true, status: true },
        });
        if (
          input.attemptNumber !== existingPayment.attemptNumber + 1 ||
          existingPayment.status !== PaymentStatus.FAILED ||
          existingPayment.stripePaymentIntentId !== null ||
          !previousIntentOperation ||
          previousIntentOperation.paymentId !== existingPayment.id ||
          previousIntentOperation.status !== ProviderOperationStatus.DEFINITIVE_FAILURE
        ) {
          throw new ConflictException('Previous payment attempt is not definitively closed');
        }
      }

      const payment = await tx.payment.create({
        data: {
          bookingIntentId: claim.bookingIntentId,
          fulfillmentWorkflowId: claim.workflowId,
          attemptNumber: input.attemptNumber,
          idempotencyKeyId: input.idempotencyKeyId,
          stripePaymentIntentId: null,
          stripeCustomerId: input.stripeCustomerId,
          amount: input.amount,
          currency,
          status: PaymentStatus.RESERVED,
        },
      });
      await tx.fulfillmentWorkflow.update({
        where: { id: claim.workflowId },
        data: { currentPaymentId: payment.id },
      });
      const operation = await this.getOrCreateOperationInTransaction(
        tx,
        claim.workflowId,
        'STRIPE',
        'PAYMENT_INTENT_CREATE',
        input.attemptNumber,
        payment.id,
      );
      // Binding must commit with the reservation. Replays never reprice or rebind it.
      await bindNewPayment?.(tx, payment.id);
      const reservation = { paymentId: payment.id, operation: toOperationRef(operation) };
      if (!prepareNewIntent) return reservation;

      // Only the creator receives the dispatch attempt. A retry must reconcile
      // the durable marker even if this process stopped before sending.
      const requestFingerprint = prepareNewIntent(payment.id);
      validateFingerprint(requestFingerprint);
      const preparedAttempt = await this.prepareAttemptInTransaction(tx, claim, operation, {
        operationId: operation.id,
        kind: 'DISPATCH',
        requestFingerprint,
      });
      return { ...reservation, preparedAttempt };
    });
    return requireApplied(result);
  }

  async getOrCreateOperation(
    claim: WorkflowClaim,
    input: OperationInput,
  ): Promise<ProviderOperationRef> {
    return this.runOperation(claim, input);
  }

  async ensureAuthorizationPrepared(
    claim: WorkflowClaim,
    input: { paymentId: string; logicalSequence: number; requestFingerprint: string },
  ): Promise<ProviderOperationRef> {
    validateFingerprint(input.requestFingerprint);
    if (!input.paymentId) throw new BadRequestException('Authorization requires a payment');
    return this.runOperation(
      claim,
      {
        provider: 'STRIPE',
        purpose: 'AUTHORIZATION',
        logicalSequence: input.logicalSequence,
        paymentId: input.paymentId,
      },
      input.requestFingerprint,
    );
  }

  private async runOperation(
    claim: WorkflowClaim,
    input: OperationInput,
    authorizationFingerprint?: string,
  ): Promise<ProviderOperationRef> {
    if (!Number.isSafeInteger(input.logicalSequence) || input.logicalSequence < 1) {
      throw new BadRequestException(
        'Provider operation logical sequence must be a positive integer',
      );
    }
    const result = await this.workflows.runFencedTransaction(claim, async (tx) => {
      const workflow = await tx.fulfillmentWorkflow.findUnique({
        where: { id: claim.workflowId },
        select: { id: true, bookingIntentId: true },
      });
      if (!workflow || workflow.bookingIntentId !== claim.bookingIntentId) {
        throw new ConflictException('Workflow claim does not match its booking intent');
      }
      await requireScopedPayment(tx, claim, input.paymentId);
      const operation = await this.getOrCreateOperationInTransaction(
        tx,
        claim.workflowId,
        input.provider,
        input.purpose,
        input.logicalSequence,
        input.paymentId,
      );
      if (authorizationFingerprint !== undefined) {
        await this.prepareAttemptInTransaction(
          tx,
          claim,
          operation,
          {
            operationId: operation.id,
            kind: 'DISPATCH',
            requestFingerprint: authorizationFingerprint,
          },
          true,
        );
      }
      return toOperationRef(operation);
    });
    return requireApplied(result);
  }
  async prepareAttempt(claim: WorkflowClaim, input: AttemptInput): Promise<ProviderAttemptRef> {
    validateFingerprint(input.requestFingerprint);
    const result = await this.workflows.runFencedTransaction(claim, async (tx) => {
      const operation = await tx.providerOperation.findFirst({
        where: { id: input.operationId, workflowId: claim.workflowId },
      });
      if (!operation) {
        throw new ConflictException('Provider operation is outside the workflow scope');
      }
      await requireScopedPayment(tx, claim, operation.paymentId);

      return this.prepareAttemptInTransaction(tx, claim, operation, input);
    });
    return requireApplied(result);
  }

  private async prepareAttemptInTransaction(
    tx: Prisma.TransactionClient,
    claim: WorkflowClaim,
    operation: OperationRecord,
    input: AttemptInput,
    reuseAuthorization = false,
  ): Promise<ProviderAttemptRef> {
    if (input.kind === ProviderAttemptKind.DISPATCH) {
      const attempts = await tx.providerAttempt.findMany({
        where: { operationId: operation.id },
        select: {
          id: true,
          operationId: true,
          kind: true,
          claimFence: true,
          requestFingerprint: true,
        },
      });
      if (reuseAuthorization) {
        const dispatch = attempts.find((attempt) => attempt.kind === ProviderAttemptKind.DISPATCH);
        if (dispatch) {
          if (dispatch.requestFingerprint !== input.requestFingerprint) {
            throw new ConflictException(
              'Authorization request does not match its original dispatch',
            );
          }
          return dispatch;
        }
      }
      if (operation.status !== ProviderOperationStatus.NOT_STARTED || attempts.length !== 0) {
        throw new ConflictException('An unresolved provider operation cannot be dispatched again');
      }
    } else if (
      operation.status !== ProviderOperationStatus.PREPARED &&
      operation.status !== ProviderOperationStatus.UNRESOLVED
    ) {
      throw new ConflictException('Only an unfinished provider operation can be reconciled');
    }

    const attempt = await tx.providerAttempt.create({
      data: {
        operationId: operation.id,
        kind: input.kind,
        status: ProviderAttemptStatus.PREPARED,
        claimFence: claim.fence,
        requestFingerprint: input.requestFingerprint,
      },
    });
    if (operation.status === ProviderOperationStatus.NOT_STARTED) {
      await tx.providerOperation.update({
        where: { id: operation.id },
        data: { status: ProviderOperationStatus.PREPARED },
      });
      // A crash before dispatch must leave a discoverable, possibly sent operation.
      if (
        input.bookingId &&
        operation.paymentId &&
        (operation.purpose === 'CAPTURE' || operation.purpose === 'ORDER_CREATE')
      ) {
        const workflow = await tx.fulfillmentWorkflow.findFirstOrThrow({
          where: {
            id: claim.workflowId,
            currentPaymentId: operation.paymentId,
            OR: [{ bookingId: input.bookingId }, { bookingId: null }],
            state: { notIn: ['COMPLETED', 'DEFINITIVE_FAILURE', 'COMPENSATING'] },
          },
          select: { firstUncertainAt: true },
        });
        await tx.fulfillmentWorkflow.update({
          where: { id: claim.workflowId },
          data: {
            bookingId: input.bookingId,
            firstUncertainAt: workflow.firstUncertainAt ?? attempt.startedAt,
            nextReconcileAt: attempt.startedAt,
          },
        });
      }
    }
    return {
      id: attempt.id,
      operationId: attempt.operationId,
      kind: attempt.kind,
      claimFence: attempt.claimFence,
    };
  }
  async recordOutcome(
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
    return recordProviderOutcome(this.prisma, this.workflows, claim, input);
  }

  async closeUnfinishedReadObservationAttempts(
    claim: WorkflowClaim,
    input: {
      operationId: string;
      closureStatus?: ProviderAttemptStatus;
    },
  ): Promise<{ closedCount: number; closedAttemptIds: string[] }> {
    return this.observations.closeUnfinishedReadObservationAttempts(claim, input);
  }

  async prepareReadObservationAttempt(
    claim: WorkflowClaim,
    input: {
      operationId: string;
      requestFingerprint: string;
    },
  ): Promise<ProviderAttemptRef> {
    return this.observations.prepareReadObservationAttempt(claim, input);
  }

  async recordReadObservationOutcome(
    claim: WorkflowClaim,
    input: RecordReadObservationOutcomeInput,
  ): Promise<OutcomeRecordResult>;
  async recordReadObservationOutcome(
    claim: WorkflowClaim,
    input: unknown,
  ): Promise<OutcomeRecordResult>;
  async recordReadObservationOutcome(
    claim: WorkflowClaim,
    rawInput: unknown,
  ): Promise<OutcomeRecordResult> {
    return this.observations.recordReadObservationOutcome(claim, rawInput);
  }

  private async getOrCreateOperationInTransaction(
    tx: Prisma.TransactionClient,
    workflowId: string,
    provider: ProviderName,
    purpose: ProviderOperationPurpose,
    logicalSequence: number,
    paymentId: string | null,
  ): Promise<OperationRecord> {
    const existing = await tx.providerOperation.findUnique({
      where: {
        workflowId_provider_purpose_logicalSequence: {
          workflowId,
          provider,
          purpose,
          logicalSequence,
        },
      },
    });
    if (existing) {
      if (existing.paymentId !== paymentId) {
        throw new ConflictException('Provider operation is already linked to another payment');
      }
      return existing;
    }

    return tx.providerOperation.create({
      data: { workflowId, provider, purpose, logicalSequence, paymentId },
    });
  }
}
