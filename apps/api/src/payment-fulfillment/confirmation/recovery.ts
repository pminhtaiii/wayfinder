import { HttpStatus } from '@nestjs/common';
import { hasStripePaymentIntentId } from '../stripe-payment-intent-reference';
import type { SagaOwnership } from '@/idempotency/payment-idempotency.service';
import type { PortInvocationControl, AuthorizeHoldOutcome } from '../ports';
import { compensate } from './compensation';
import { ConfirmationServices, describeError, isOwnershipLost } from './types';

export async function recoverBackground(
  services: ConfirmationServices,
  paymentId: string,
  idempotencyKey: string,
  userId: string,
  ownership: SagaOwnership,
  error: unknown,
): Promise<void> {
  try {
    try {
      await services.idempotency.assertOwned(ownership);
    } catch (leaseError: unknown) {
      services.logger.warn(
        `[handleBackgroundError] Ownership lost in handleBackgroundError for key ${idempotencyKey}: ${
          leaseError instanceof Error ? leaseError.message : String(leaseError)
        }`,
      );
      return;
    }

    const control: PortInvocationControl = {
      beforeInvoke: () => services.idempotency.assertOwned(ownership),
    };

    const payment = await services.prisma.payment.findUnique({
      where: { id: paymentId, bookingIntent: { userId } },
      include: {
        ancillarySelection: {
          include: {
            seatSelections: true,
            baggageSelections: true,
          },
        },
      },
    });

    if (
      !payment ||
      payment.fulfillmentWorkflowId ||
      payment.status === 'RESERVED' ||
      !hasStripePaymentIntentId(payment) ||
      payment.status === 'SUCCEEDED' ||
      payment.status === 'CANCELLED' ||
      payment.status === 'FAILED' ||
      payment.status === 'EXPIRED'
    ) {
      return;
    }

    let authOutcome: AuthorizeHoldOutcome;
    try {
      authOutcome = await services.paymentGateway.authorizeHold(
        payment.stripePaymentIntentId,
        control,
      );
    } catch (gatewayErr: unknown) {
      if (isOwnershipLost(gatewayErr)) {
        return;
      }
      services.logger.warn(
        `[handleBackgroundError] Failed to retrieve payment intent for payment ${paymentId}: ${
          gatewayErr instanceof Error ? gatewayErr.message : String(gatewayErr)
        }`,
      );
      return;
    }

    if (
      authOutcome.status !== 'authorized' &&
      authOutcome.status !== 'voided' &&
      authOutcome.status !== 'captured'
    ) {
      services.logger.warn(
        `[handleBackgroundError] Payment intent for payment ${paymentId} is in non-final status: ${
          authOutcome.rawStatus || authOutcome.status
        }. Warning and returning early for authoritative recovery.`,
      );
      return;
    }

    if (authOutcome.status === 'captured') {
      const recoveryPoint = await services.idempotency.getResumePoint(idempotencyKey);
      if (recoveryPoint !== 'captured' && recoveryPoint !== 'completed') {
        try {
          await services.idempotency.advanceSagaCheckpoint(ownership, 'captured');
        } catch (updateErr: unknown) {
          services.logger.error(
            `[handleBackgroundError] Failed to advance recovery point to 'captured' for payment ${paymentId}: ${
              updateErr instanceof Error ? updateErr.message : String(updateErr)
            }`,
          );
        }
      }

      services.logger.error(
        `[handleBackgroundError] CRITICAL: Background confirmation failed after Stripe capture for payment ${paymentId}. Customer has been charged. Retries will attempt to resume post-capture updates.`,
        error instanceof Error ? error.stack : undefined,
      );
      return;
    }

    const result = await compensate(
      services,
      { payment, ownership, userId, control },
      authOutcome.status,
      { kind: 'background' },
    );
    if (result.kind !== 'failure') return;
    const errObj = describeError(error);
    await services.idempotency.completeSagaKeyAtomic(ownership, HttpStatus.BAD_GATEWAY, {
      success: false,
      error: `Background processing failed: ${errObj.message || 'Unknown error'}. Hold released.`,
      bookingStatus: result.bookingStatus,
    });
  } catch (err: unknown) {
    if (isOwnershipLost(err)) return;
    const errorObj = describeError(err);
    services.logger.error(
      `[handleBackgroundError] Error in handleBackgroundError: ${errorObj.message}`,
      errorObj.stack,
    );
  }
}
