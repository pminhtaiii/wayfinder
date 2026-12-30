import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  InternalServerErrorException,
  HttpStatus,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { PaymentStatus } from '@prisma/client';
import { type ProviderOperationRef } from '@/payment-fulfillment/provider-operation.service';
import { type WorkflowClaim } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { majorUnitsToMinor } from './payment-terms';
import type { ClaimedPayment, IntentReservation, PaymentLease } from './claimed-payment.types';
import { dispatchPaymentIntent } from './dispatch-payment-intent';
import { replayPaymentIntent } from './replay-payment-intent';

export async function runClaimedPayment(
  payment: ClaimedPayment,
  acquiredClaim: WorkflowClaim,
): Promise<PaymentResponseDto> {
  const {
    dto,
    userId,
    idempotencyKey,
    intent,
    pendingReplay,
    boundAmount,
    validatedAncillary,
    workflowRepository,
    providerOperationService,
    prisma,
    idempotencyService,
    stripeService,
  } = payment;
  let claim: WorkflowClaim = acquiredClaim;
  let claimLost = false;
  let claimReleased = false;

  // Serialized renewal promise chain ensuring no interval overwrite and leak-free awaiting
  let renewalChain: Promise<void> = Promise.resolve();
  let timerSuspended = false;

  const triggerRenewal = (): Promise<void> => {
    if (claimLost || claimReleased || timerSuspended || !workflowRepository) {
      return Promise.resolve();
    }
    const doRenew = async (): Promise<void> => {
      if (claimLost || claimReleased || !workflowRepository) {
        return;
      }
      try {
        const renewed = await workflowRepository.renewClaim(claim);
        if (!renewed) {
          claimLost = true;
        } else {
          claim = renewed;
        }
      } catch {
        claimLost = true;
      }
    };
    renewalChain = renewalChain.then(doRenew, doRenew);
    return renewalChain;
  };

  // Single unified 30s background renewal timer across ALL provider awaits
  const renewalTimer = setInterval(() => {
    if (claimLost || claimReleased || !workflowRepository) {
      clearInterval(renewalTimer);
      return;
    }
    if (timerSuspended) {
      return;
    }
    triggerRenewal();
  }, 30_000);
  renewalTimer.unref();

  const settleRenewals = async (): Promise<void> => {
    while (true) {
      const current = renewalChain;
      try {
        await current;
      } catch {
        // all rejections handled
      }
      if (renewalChain === current) {
        break;
      }
    }
  };

  const stopRenewalTimer = async (): Promise<void> => {
    timerSuspended = true;
    clearInterval(renewalTimer);
    await settleRenewals();
  };

  const safeRelease = async (): Promise<boolean> => {
    await stopRenewalTimer();
    if (claimReleased) {
      return true;
    }
    claimReleased = true;
    if (claimLost || !workflowRepository) {
      return false;
    }
    return await workflowRepository.releaseClaim(claim);
  };

  const checkClaimLoss = async (pid: string): Promise<PaymentResponseDto | null> => {
    await settleRenewals();
    if (claimLost) {
      await safeRelease();
      const pendingResponse: PaymentResponseDto = {
        paymentId: pid,
        clientSecret: '',
        status: 'PENDING',
      };
      await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
      await idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
      return pendingResponse;
    }
    return null;
  };

  try {
    // 3. User & Stripe customer ID
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, stripeCustomerId: true },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    let stripeCustomerId = user.stripeCustomerId;
    if (!stripeCustomerId) {
      if (pendingReplay) return pendingReplay;
      const customer = await stripeService.createCustomer(
        user.email,
        undefined,
        `customer-create:${userId}`,
      );
      timerSuspended = true;
      await settleRenewals();
      if (claimLost) {
        await safeRelease();
        const existingWf = await prisma.fulfillmentWorkflow.findUnique({
          where: { bookingIntentId: dto.bookingIntentId },
          select: { currentPaymentId: true },
        });
        if (existingWf?.currentPaymentId) {
          const pendingResponse: PaymentResponseDto = {
            paymentId: existingWf.currentPaymentId,
            clientSecret: '',
            status: 'PENDING',
          };
          await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
          return pendingResponse;
        }
        throw new ConflictException('Workflow claim lease expired during customer creation');
      }
      stripeCustomerId = customer.id;
      const customerWriteResult = await workflowRepository.runFencedTransaction(
        claim,
        async (tx) => {
          const intent = await tx.bookingIntent.findUnique({
            where: { id: dto.bookingIntentId },
            select: { userId: true },
          });
          if (!intent || intent.userId !== userId) {
            throw new ForbiddenException('User is not authorized for this booking intent');
          }
          await tx.user.updateMany({
            where: { id: userId, stripeCustomerId: null },
            data: { stripeCustomerId },
          });
        },
      );

      if (customerWriteResult.kind !== 'APPLIED') {
        claimLost = true;
        await safeRelease();
        const existingWf = await prisma.fulfillmentWorkflow.findUnique({
          where: { bookingIntentId: dto.bookingIntentId },
          select: { currentPaymentId: true },
        });
        if (existingWf?.currentPaymentId) {
          const pendingResponse: PaymentResponseDto = {
            paymentId: existingWf.currentPaymentId,
            clientSecret: '',
            status: 'PENDING',
          };
          await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
          return pendingResponse;
        }
        throw new ConflictException('Workflow claim lease expired during customer creation');
      }

      timerSuspended = false;
    }

    const [keyRecord, currentWf] = await Promise.all([
      prisma.idempotencyKey.findUnique({
        where: { key: idempotencyKey },
        select: { id: true },
      }),
      prisma.fulfillmentWorkflow.findUnique({
        where: { bookingIntentId: dto.bookingIntentId },
        select: { id: true, currentPaymentId: true },
      }),
    ]);
    if (!keyRecord) {
      throw new InternalServerErrorException('Idempotency key record not found');
    }

    const amountInCents = validatedAncillary
      ? majorUnitsToMinor(validatedAncillary.grandTotal)
      : (boundAmount ?? majorUnitsToMinor(String(intent.confirmedPrice)));
    const currency = (validatedAncillary?.currency ?? intent.currency).toLowerCase();

    // Finding 4 & 6: Derive allowed sequence (1 or 2) from durable state
    let targetAttemptNumber: 1 | 2 = 1;
    if (pendingReplay && currentWf?.currentPaymentId !== pendingReplay.paymentId)
      return pendingReplay;
    if (currentWf?.currentPaymentId) {
      const priorPayment = await prisma.payment.findUnique({
        where: { id: currentWf.currentPaymentId },
        select: {
          attemptNumber: true,
          status: true,
          stripePaymentIntentId: true,
        },
      });

      if (pendingReplay && priorPayment?.status !== PaymentStatus.CREATED) return pendingReplay;
      if (priorPayment) {
        if (
          priorPayment.attemptNumber === 1 &&
          priorPayment.status === PaymentStatus.FAILED &&
          priorPayment.stripePaymentIntentId === null
        ) {
          const priorOp = await prisma.providerOperation.findUnique({
            where: {
              workflowId_provider_purpose_logicalSequence: {
                workflowId: currentWf.id,
                provider: 'STRIPE',
                purpose: 'PAYMENT_INTENT_CREATE',
                logicalSequence: 1,
              },
            },
            select: { status: true },
          });

          if (priorOp?.status === 'DEFINITIVE_FAILURE') {
            targetAttemptNumber = 2;
          }
        } else if (priorPayment.attemptNumber === 2) {
          if (priorPayment.status === PaymentStatus.FAILED) {
            throw new BadRequestException('Payment attempts exhausted');
          }
          targetAttemptNumber = 2;
        } else if (priorPayment.attemptNumber > 2) {
          throw new BadRequestException('Payment attempts exhausted');
        }
      }
    }

    // Keep the quote binding and the reservation in the same fenced commit.
    const expectedIntent = (now: Date) => ({
      id: dto.bookingIntentId,
      userId,
      AND: [{ currentAncillarySelectionId: intent.currentAncillarySelectionId }],
      ancillaryVersion: intent.ancillaryVersion ?? undefined,
      currency: intent.currency,
      confirmedPrice: intent.confirmedPrice,
      intentExpiresAt: { gt: now },
      OR: [{ offerExpiresAt: null }, { offerExpiresAt: { gt: now } }],
    });
    const intentFingerprint = (paymentId: string) => {
      const hash = crypto
        .createHash('sha256')
        .update(`${dto.bookingIntentId}:${paymentId}:${targetAttemptNumber}`)
        .digest('hex');
      return `sha256:${hash}`;
    };
    const { paymentId, operation, preparedAttempt } =
      await providerOperationService.reservePaymentAndIntentCreate(
        claim,
        {
          idempotencyKeyId: keyRecord.id,
          attemptNumber: targetAttemptNumber,
          amount: amountInCents,
          currency,
          stripeCustomerId,
        },
        async (tx, paymentId) => {
          const now = new Date();
          await tx.bookingIntent.update({
            where: {
              ...expectedIntent(now),
              status: intent.status === 'PENDING' ? 'PENDING' : 'AWAITING_PAYMENT',
            },
            data: { paymentAttemptCount: targetAttemptNumber, status: 'AWAITING_PAYMENT' },
          });
          if (validatedAncillary) {
            const selection = await tx.ancillarySelection.updateMany({
              where: {
                id: validatedAncillary.selectionId,
                bookingIntentId: dto.bookingIntentId,
                version: validatedAncillary.selectionVersion,
                status: 'VALIDATED',
                currency: validatedAncillary.currency,
                validatedBaseAmount: validatedAncillary.baseAmount,
                validatedGrandTotal: validatedAncillary.grandTotal,
                validatedAt: { gte: new Date(now.getTime() - 60_000) },
                validationLeaseToken: null,
                validationLeaseExpiresAt: null,
              },
              data: { status: 'PAYMENT_BOUND' },
            });
            if (selection.count !== 1)
              throw new ConflictException('Ancillary payment terms changed');
          }
          if (dto.ancillarySelectionId) {
            await tx.payment.update({
              where: { id: paymentId, fulfillmentWorkflowId: claim.workflowId, status: 'RESERVED' },
              data: {
                ancillarySelectionId: dto.ancillarySelectionId,
                ancillarySelectionVersion: dto.ancillarySelectionVersion,
              },
            });
          }
        },
        intentFingerprint,
      );

    if (pendingReplay && (preparedAttempt || paymentId !== pendingReplay.paymentId))
      return pendingReplay;
    // Only this transaction's own PREPARED dispatch may proceed without a replay lookup.
    if (
      preparedAttempt &&
      (preparedAttempt.kind !== 'DISPATCH' ||
        preparedAttempt.operationId !== operation.id ||
        preparedAttempt.claimFence !== claim.fence ||
        operation.workflowId !== claim.workflowId ||
        operation.paymentId !== paymentId ||
        operation.logicalSequence !== targetAttemptNumber ||
        operation.provider !== 'STRIPE' ||
        operation.purpose !== 'PAYMENT_INTENT_CREATE')
    )
      throw new ConflictException('Prepared payment attempt does not match this reservation');

    const [currentPayment, currentOperation, existingAttempts] = preparedAttempt
      ? ([null, null, []] as const)
      : await Promise.all([
          prisma.payment.findUnique({
            where: { id: paymentId },
            select: {
              status: true,
              stripePaymentIntentId: true,
              ancillarySelectionId: true,
              ancillarySelectionVersion: true,
            },
          }),
          prisma.providerOperation.findUnique({
            where: { id: operation.id },
            select: { status: true },
          }),
          prisma.providerAttempt.findMany({
            where: { operationId: operation.id },
            select: { id: true },
            take: 1,
          }),
        ]);
    if (
      !preparedAttempt &&
      (!currentPayment ||
        (currentPayment.ancillarySelectionId ?? null) !== (dto.ancillarySelectionId ?? null) ||
        (currentPayment.ancillarySelectionVersion ?? null) !==
          (dto.ancillarySelectionVersion ?? null))
    )
      throw new ConflictException('Payment reservation terms changed');

    const hasExistingAttempts = existingAttempts.length > 0;

    // Helper for authorization preparation (Finding 4)
    const ensureAuthorizationPrepared = async (): Promise<ProviderOperationRef> => {
      if (!providerOperationService) {
        throw new InternalServerErrorException('Provider operation service is unavailable');
      }
      const authRawHash = crypto
        .createHash('sha256')
        .update(`${dto.bookingIntentId}:${paymentId}:auth:${targetAttemptNumber}`)
        .digest('hex');
      return providerOperationService.ensureAuthorizationPrepared(claim, {
        logicalSequence: targetAttemptNumber,
        paymentId,
        requestFingerprint: `sha256:${authRawHash.slice(0, 64)}`,
      });
    };

    // Renewals replace the current claim. Read it at the point of each fenced operation.
    const lease: PaymentLease = {
      get claim() {
        return claim;
      },
      get claimLost() {
        return claimLost;
      },
      triggerRenewal,
      settleRenewals,
      stopRenewalTimer,
      safeRelease,
      checkClaimLoss,
    };
    const reservation: IntentReservation = {
      paymentId,
      operation,
      amountInCents,
      currency,
      stripeCustomerId,
      currentPayment,
      currentOperation,
      ensureAuthorizationPrepared,
    };
    // Check if existing attempts / unfinished or confirmed operation exists (Finding 1 & 3: Port Replay)
    if (
      pendingReplay ||
      hasExistingAttempts ||
      currentOperation?.status === 'PREPARED' ||
      currentOperation?.status === 'UNRESOLVED' ||
      currentOperation?.status === 'CONFIRMED'
    ) {
      return await replayPaymentIntent(payment, reservation, lease);
    }
    return await dispatchPaymentIntent(payment, reservation, lease, {
      preparedAttempt,
      expectedIntent,
      targetAttemptNumber,
      intentFingerprint,
    });
  } finally {
    await stopRenewalTimer();
    try {
      await safeRelease();
    } catch {
      // Ignore secondary errors on release
    }
  }
}
