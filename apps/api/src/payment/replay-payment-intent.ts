import { ConflictException, InternalServerErrorException, HttpStatus } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { type ProviderAttemptRef } from '@/payment-fulfillment/provider-operation.service';
import {
  type PortInvocationControl,
  type StripeIntentObservation,
} from '@/payment-fulfillment/ports';
import { isValidClientSecretForIntent } from './payment-terms';
import type { ClaimedPayment, IntentReservation, PaymentLease } from './claimed-payment.types';

export async function replayPaymentIntent(
  {
    dto,
    idempotencyKey,
    idempotencyService,
    paymentGateway,
    providerOperationService,
  }: ClaimedPayment,
  reservation: IntentReservation,
  lease: PaymentLease,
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
  // Unknown/missing intent ID: remains stable pending, no new financial operation
  if (!currentPayment?.stripePaymentIntentId) {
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

  const knownIntentId = currentPayment.stripePaymentIntentId;

  if (currentOperation?.status === 'DEFINITIVE_FAILURE') {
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

  const isConfirmedReplay = currentOperation?.status === 'CONFIRMED';
  if (isConfirmedReplay) {
    await ensureAuthorizationPrepared();
    await providerOperationService.closeUnfinishedReadObservationAttempts(lease.claim, {
      operationId: operation.id,
    });
  }

  // Prepare distinct attempt: read-observation if confirmed, ordinary reconciliation if unfinished
  const reconHash = crypto
    .createHash('sha256')
    .update(`${dto.bookingIntentId}:${paymentId}:recon:${knownIntentId}:${Date.now()}`)
    .digest('hex');
  const requestFingerprint = `sha256:${reconHash.slice(0, 64)}`;

  let reconAttempt: ProviderAttemptRef;
  if (isConfirmedReplay) {
    reconAttempt = await providerOperationService.prepareReadObservationAttempt(lease.claim, {
      operationId: operation.id,
      requestFingerprint,
    });
  } else {
    reconAttempt = await providerOperationService.prepareAttempt(lease.claim, {
      operationId: operation.id,
      kind: 'RECONCILIATION',
      requestFingerprint,
    });
  }

  const reconControl: PortInvocationControl = {
    beforeInvoke: async () => {
      triggerRenewal();
      await settleRenewals();
      if (lease.claimLost) {
        throw new ConflictException('Workflow claim lease expired while waiting in dispatch queue');
      }
    },
    idempotencyKey: `${dto.bookingIntentId}:${paymentId}:recon:${knownIntentId}`,
    attemptId: reconAttempt.id,
    operationId: operation.id,
    claimFence: lease.claim.fence,
  };

  let observation: StripeIntentObservation;
  try {
    if (!paymentGateway.observePaymentIntent) {
      throw new InternalServerErrorException('Payment gateway observePaymentIntent is unavailable');
    }
    observation = await paymentGateway.observePaymentIntent(knownIntentId, reconControl);
  } catch (obsError) {
    await stopRenewalTimer();
    await settleRenewals();
    if (
      lease.claimLost ||
      (obsError instanceof ConflictException && obsError.message.includes('lease expired'))
    ) {
      const pendingLoss = await checkClaimLoss(paymentId);
      if (pendingLoss) return pendingLoss;
    }

    // Error / unavailable: record unresolved outcome, safe release, return stable pending
    if (isConfirmedReplay) {
      await providerOperationService.recordReadObservationOutcome(lease.claim, {
        attemptId: reconAttempt.id,
        outcome: 'UNRESOLVED',
        eventType: 'PAYMENT_INTENT_UNRESOLVED',
        providerObjectId: knownIntentId,
        amount: null,
        currency: null,
        observedAt: new Date(),
        safeEvidence: {
          providerStatus: 'unavailable',
          providerEventId: null,
          evidenceSource: 'AUTHORITATIVE_READ',
          linkage: {
            bookingIntentMatched: false,
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      });
    } else {
      await providerOperationService.recordOutcome(lease.claim, {
        attemptId: reconAttempt.id,
        outcome: 'UNRESOLVED',
        eventType: 'PAYMENT_INTENT_UNRESOLVED',
        providerObjectId: knownIntentId,
        amount: null,
        currency: null,
        observedAt: new Date(),
        safeEvidence: {
          providerStatus: 'unavailable',
          providerEventId: null,
          evidenceSource: 'AUTHORITATIVE_READ',
          linkage: {
            bookingIntentMatched: false,
            offerMatched: false,
            passengerSetMatched: false,
            itineraryMatched: false,
          },
        },
      });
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

  await stopRenewalTimer();
  await settleRenewals();
  const lossAfterRecon = await checkClaimLoss(paymentId);
  if (lossAfterRecon) return lossAfterRecon;

  // Verify observation facts strictly (Finding 6: canonical secret prefix binding)
  const obsMatchesId = observation.intentId === knownIntentId;
  const obsSecretBinds = isValidClientSecretForIntent(observation.clientSecret, knownIntentId);
  const obsMatchesAmount =
    typeof observation.amount === 'number' &&
    Number.isSafeInteger(observation.amount) &&
    observation.amount === amountInCents;
  const obsMatchesCurrency =
    typeof observation.currency === 'string' &&
    observation.currency.toLowerCase() === currency.toLowerCase();
  const obsMatchesBookingIntent =
    observation.linkage?.observedBookingIntentId === dto.bookingIntentId;
  const obsMatchesPayment = observation.linkage?.observedPaymentId === paymentId;
  const obsMatchesCustomer =
    !stripeCustomerId || observation.linkage?.observedStripeCustomerId === stripeCustomerId;

  const observationVerified =
    obsMatchesId &&
    obsSecretBinds &&
    obsMatchesAmount &&
    obsMatchesCurrency &&
    obsMatchesBookingIntent &&
    obsMatchesPayment &&
    obsMatchesCustomer;

  const needsConfirmation =
    observation.rawStatus === 'requires_confirmation' ||
    observation.rawStatus === 'requires_payment_method';
  if (
    observationVerified &&
    needsConfirmation &&
    observation.outcome !== 'UNRESOLVED' &&
    observation.outcome !== 'DEFINITIVE_FAILURE'
  ) {
    if (isConfirmedReplay) {
      const recordResult = await providerOperationService.recordReadObservationOutcome(
        lease.claim,
        {
          attemptId: reconAttempt.id,
          outcome: 'CONFIRMED',
          eventType: 'PAYMENT_INTENT_OBSERVED',
          providerObjectId: knownIntentId,
          amount: amountInCents,
          currency: currency.toLowerCase(),
          observedAt: observation.observedAt ?? new Date(),
          safeEvidence: {
            providerStatus: observation.rawStatus ?? null,
            providerEventId: null,
            evidenceSource: 'AUTHORITATIVE_READ',
            linkage: {
              bookingIntentMatched: true,
              offerMatched: false,
              passengerSetMatched: false,
              itineraryMatched: false,
            },
          },
        },
      );

      if (recordResult.kind === 'EVIDENCE_ONLY') {
        throw new ConflictException('Workflow claim lost before exposing payment secret');
      }

      const lossAfterObs = await checkClaimLoss(paymentId);
      if (lossAfterObs) return lossAfterObs;

      const released = await safeRelease();
      if (!released) {
        throw new ConflictException('Workflow claim lost before exposing payment secret');
      }

      const responseBody: PaymentResponseDto = {
        paymentId,
        clientSecret: observation.clientSecret ?? '',
        status: 'CREATED',
      };
      await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
      await idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, responseBody);
      return responseBody;
    } else {
      const recordResult = await providerOperationService.recordOutcome(lease.claim, {
        attemptId: reconAttempt.id,
        outcome: 'CONFIRMED',
        eventType: 'PAYMENT_INTENT_RECONCILED',
        providerObjectId: knownIntentId,
        amount: amountInCents,
        currency: currency.toLowerCase(),
        observedAt: observation.observedAt ?? new Date(),
        safeEvidence: {
          providerStatus: observation.rawStatus ?? null,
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

      if (recordResult.kind === 'EVIDENCE_ONLY') {
        throw new ConflictException('Workflow claim lost before exposing payment secret');
      }

      await ensureAuthorizationPrepared();

      const lossAfterPrep = await checkClaimLoss(paymentId);
      if (lossAfterPrep) return lossAfterPrep;

      const released = await safeRelease();
      if (!released) {
        throw new ConflictException('Workflow claim lost before exposing payment secret');
      }

      const responseBody: PaymentResponseDto = {
        paymentId,
        clientSecret: observation.clientSecret ?? '',
        status: 'CREATED',
      };
      await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
      await idempotencyService.completeKey(idempotencyKey, HttpStatus.CREATED, responseBody);
      return responseBody;
    }
  }

  // Unverified or mismatched facts: record outcome and return stable PENDING
  if (isConfirmedReplay) {
    await providerOperationService.recordReadObservationOutcome(lease.claim, {
      attemptId: reconAttempt.id,
      outcome: observation.outcome === 'DEFINITIVE_FAILURE' ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
      eventType:
        observation.outcome === 'DEFINITIVE_FAILURE'
          ? 'PAYMENT_INTENT_FAILED'
          : 'PAYMENT_INTENT_UNRESOLVED',
      providerObjectId: knownIntentId,
      amount: observation.amount ?? null,
      currency: observation.currency?.toLowerCase() ?? null,
      observedAt: observation.observedAt ?? new Date(),
      safeEvidence: {
        providerStatus: observation.rawStatus ?? null,
        providerEventId: null,
        evidenceSource: 'AUTHORITATIVE_READ',
        linkage: {
          bookingIntentMatched: obsMatchesBookingIntent,
          offerMatched: false,
          passengerSetMatched: false,
          itineraryMatched: false,
        },
      },
    });
  } else {
    await providerOperationService.recordOutcome(lease.claim, {
      attemptId: reconAttempt.id,
      outcome: observation.outcome === 'DEFINITIVE_FAILURE' ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
      eventType:
        observation.outcome === 'DEFINITIVE_FAILURE'
          ? 'PAYMENT_INTENT_FAILED'
          : 'PAYMENT_INTENT_UNRESOLVED',
      providerObjectId: knownIntentId,
      amount: observation.amount ?? null,
      currency: observation.currency?.toLowerCase() ?? null,
      observedAt: observation.observedAt ?? new Date(),
      safeEvidence: {
        providerStatus: observation.rawStatus ?? null,
        providerEventId: null,
        evidenceSource: 'AUTHORITATIVE_READ',
        linkage: {
          bookingIntentMatched: obsMatchesBookingIntent,
          offerMatched: false,
          passengerSetMatched: false,
          itineraryMatched: false,
        },
      },
    });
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
