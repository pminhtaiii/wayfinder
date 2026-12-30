import { ConflictException, InternalServerErrorException, HttpStatus } from '@nestjs/common';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { Prisma } from '@prisma/client';
import { type ProviderAttemptRef } from '@/payment-fulfillment/provider-operation.service';
import {
  type CreatePaymentIntentInput,
  type CreatePaymentIntentOutcome,
  type PortInvocationControl,
} from '@/payment-fulfillment/ports';
import { isValidClientSecretForIntent } from './payment-terms';
import type { ClaimedPayment, IntentReservation, PaymentLease } from './claimed-payment.types';

export async function dispatchPaymentIntent(
  {
    dto,
    idempotencyKey,
    idempotencyService,
    paymentGateway,
    providerOperationService,
    auditService,
    prisma,
    userId,
    ipAddress,
    validatedAncillary,
  }: ClaimedPayment,
  reservation: IntentReservation,
  lease: PaymentLease,
  {
    preparedAttempt,
    expectedIntent,
    targetAttemptNumber,
    intentFingerprint,
  }: {
    preparedAttempt?: ProviderAttemptRef;
    expectedIntent(now: Date): Prisma.BookingIntentWhereUniqueInput;
    targetAttemptNumber: number;
    intentFingerprint(paymentId: string): string;
  },
): Promise<PaymentResponseDto> {
  const {
    paymentId,
    operation,
    stripeCustomerId,
    amountInCents,
    currency,
    currentPayment,
    currentOperation,
    ensureAuthorizationPrepared,
  } = reservation;
  const { triggerRenewal, settleRenewals, stopRenewalTimer, checkClaimLoss, safeRelease } = lease;
  // 5. Fresh Dispatch: Prepare attempt before provider invocation (outside DB transaction)
  // A prior process may have stopped after reservation but before dispatch.
  // Never attach today's selection to an unbound or stale reservation.
  let attempt = preparedAttempt;
  if (!attempt) {
    const boundIntent = await prisma.bookingIntent.findUnique({
      where: {
        ...expectedIntent(new Date()),
        status: 'AWAITING_PAYMENT',
        paymentAttemptCount: targetAttemptNumber,
      },
      select: { id: true },
    });
    if (
      !boundIntent ||
      validatedAncillary ||
      currentPayment?.status !== 'RESERVED' ||
      currentPayment.stripePaymentIntentId !== null ||
      currentOperation?.status !== 'NOT_STARTED'
    )
      throw new ConflictException('Payment reservation is not ready for dispatch');
    attempt = await providerOperationService.prepareAttempt(lease.claim, {
      operationId: operation.id,
      kind: 'DISPATCH',
      requestFingerprint: intentFingerprint(paymentId),
    });
  }

  // Invocation control with dispatch boundary recheck/renewal
  const control: PortInvocationControl = {
    beforeInvoke: async () => {
      triggerRenewal();
      await settleRenewals();
      if (lease.claimLost) {
        throw new ConflictException('Workflow claim lease expired while waiting in dispatch queue');
      }
    },
    idempotencyKey: `${dto.bookingIntentId}:${paymentId}`,
    attemptId: attempt.id,
    operationId: operation.id,
    claimFence: lease.claim.fence,
  };

  const input: CreatePaymentIntentInput = {
    paymentId,
    bookingIntentId: dto.bookingIntentId,
    idempotencyKey: `${dto.bookingIntentId}:${paymentId}`,
    amount: amountInCents,
    currency,
    stripeCustomerId,
    metadata: {
      bookingIntentId: dto.bookingIntentId,
      paymentId,
    },
  };

  // 6. Invoke provider port
  let gatewayOutcome: CreatePaymentIntentOutcome;
  try {
    if (!paymentGateway.createPaymentIntent) {
      throw new InternalServerErrorException('Payment gateway createPaymentIntent is unavailable');
    }
    gatewayOutcome = await paymentGateway.createPaymentIntent(input, control);
  } catch (dispatchError) {
    await stopRenewalTimer();
    await settleRenewals();
    if (
      lease.claimLost ||
      (dispatchError instanceof ConflictException &&
        dispatchError.message.includes('lease expired'))
    ) {
      const pendingLoss = await checkClaimLoss(paymentId);
      if (pendingLoss) return pendingLoss;
    }

    gatewayOutcome = {
      outcome: 'UNRESOLVED',
      intentId: null,
      clientSecret: null,
      observedAt: new Date(),
      provenance: {
        provider: 'STRIPE',
        source: 'HTTP_RESPONSE',
        observedAt: new Date(),
        attemptId: attempt.id,
        operationId: operation.id,
        claimFence: lease.claim.fence,
      },
      linkage: {
        observedStripeCustomerId: null,
        observedBookingIntentId: null,
        observedPaymentId: null,
      },
      errorMessage: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
    };
  }

  await stopRenewalTimer();
  await settleRenewals();

  // 7. Verify raw facts strictly against expected
  const validIntentId =
    typeof gatewayOutcome.intentId === 'string' && gatewayOutcome.intentId.startsWith('pi_')
      ? gatewayOutcome.intentId
      : null;
  const hasValidIntentId = validIntentId !== null;
  const hasClientSecret = isValidClientSecretForIntent(gatewayOutcome.clientSecret, validIntentId);
  const matchesAmount =
    typeof gatewayOutcome.amount === 'number' &&
    Number.isSafeInteger(gatewayOutcome.amount) &&
    gatewayOutcome.amount === amountInCents;
  const matchesCurrency =
    typeof gatewayOutcome.currency === 'string' &&
    gatewayOutcome.currency.toLowerCase() === currency.toLowerCase();
  const linkage = gatewayOutcome.linkage;
  const matchesBookingIntent = linkage?.observedBookingIntentId === dto.bookingIntentId;
  const matchesPayment = linkage?.observedPaymentId === paymentId;
  const matchesCustomer =
    !stripeCustomerId || linkage?.observedStripeCustomerId === stripeCustomerId;

  const factsConsistent =
    hasValidIntentId &&
    hasClientSecret &&
    matchesAmount &&
    matchesCurrency &&
    matchesBookingIntent &&
    matchesPayment &&
    matchesCustomer;

  const normalizedOutcome =
    factsConsistent && gatewayOutcome.outcome === 'CONFIRMED'
      ? 'CONFIRMED'
      : gatewayOutcome.outcome === 'DEFINITIVE_FAILURE'
        ? 'DEFINITIVE_FAILURE'
        : 'UNRESOLVED';

  // 8. Record outcome under claim fence
  await settleRenewals();
  const recordResult = await providerOperationService.recordOutcome(lease.claim, {
    evidenceOnly: lease.claimLost,
    attemptId: attempt.id,
    outcome: normalizedOutcome,
    eventType:
      normalizedOutcome === 'CONFIRMED'
        ? 'PAYMENT_INTENT_CREATED'
        : normalizedOutcome === 'DEFINITIVE_FAILURE'
          ? 'PAYMENT_INTENT_FAILED'
          : 'PAYMENT_INTENT_UNRESOLVED',
    providerObjectId: normalizedOutcome === 'CONFIRMED' ? gatewayOutcome.intentId : null,
    amount: gatewayOutcome.amount ?? null,
    currency: gatewayOutcome.currency ? gatewayOutcome.currency.toLowerCase() : null,
    observedAt: gatewayOutcome.observedAt ?? new Date(),
    safeEvidence: {
      providerStatus: gatewayOutcome.rawStatus ?? null,
      providerEventId: gatewayOutcome.provenance?.providerEventId ?? null,
      evidenceSource: 'HTTP_RESPONSE',
      linkage: {
        bookingIntentMatched: matchesBookingIntent,
        offerMatched: false,
        passengerSetMatched: false,
        itineraryMatched: false,
      },
    },
  });

  if (recordResult.kind === 'EVIDENCE_ONLY') {
    const pendingLoss = await checkClaimLoss(paymentId);
    if (pendingLoss) return pendingLoss;
    throw new ConflictException('Workflow claim lost before exposing payment secret');
  }

  if (normalizedOutcome === 'CONFIRMED') {
    const lossBeforeAuth = await checkClaimLoss(paymentId);
    if (lossBeforeAuth) return lossBeforeAuth;

    // 9. Finding 4: Record authorization preparation before browser Stripe confirmation
    await ensureAuthorizationPrepared();

    const lossAfterAuth = await checkClaimLoss(paymentId);
    if (lossAfterAuth) return lossAfterAuth;

    // Finding 1: Release claim lease with loss check before returning secret
    const released = await safeRelease();
    if (!released) {
      throw new ConflictException('Workflow claim lost before exposing payment secret');
    }

    await auditService.createLog(prisma, {
      userId,
      action: 'payment_created',
      resourceType: 'Payment',
      resourceId: paymentId,
      ipAddress,
      metadata: {
        bookingIntentId: dto.bookingIntentId,
        amount: amountInCents,
        attemptNumber: targetAttemptNumber,
      },
    });

    const responseBody: PaymentResponseDto = {
      paymentId,
      clientSecret: gatewayOutcome.clientSecret ?? '',
      status: 'CREATED',
    };
    await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
    await idempotencyService.completeKey(idempotencyKey, HttpStatus.CREATED, responseBody);
    return responseBody;
  }

  await safeRelease();

  const pendingResponse: PaymentResponseDto = {
    paymentId,
    clientSecret: '',
    status: 'PENDING',
  };
  await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
  await idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
  return pendingResponse;
}
