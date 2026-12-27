import { HttpException, HttpStatus } from '@nestjs/common';
import { AuthorizeHoldOutcome, CapturePaymentOutcome } from '../ports';
import { compensate } from './compensation';
import { BookingConfirmation, ConfirmationServices, isOwnershipLost } from './types';

export async function capturePayment(
  services: ConfirmationServices,
  request: BookingConfirmation,
): Promise<{ kind: 'captured' } | { kind: 'succeeded'; response: unknown }> {
  const { payment, ownership: currentOwnership, control, bookingId } = request;
  const idempotencyKey = currentOwnership.key;
  let captureOutcome: CapturePaymentOutcome | undefined;
  let captureFailed = false;
  let initialCaptureError: Error | undefined;

  try {
    captureOutcome = await services.paymentGateway.capturePayment(
      payment.stripePaymentIntentId,
      `${idempotencyKey}-stripe-capture`,
      control,
    );
    if (!captureOutcome || !captureOutcome.success || captureOutcome.status !== 'succeeded') {
      captureFailed = true;
      initialCaptureError = new Error(
        `Payment capture returned non-success status: ${captureOutcome?.status ?? 'unknown'}`,
      );
    }
  } catch (captureError: unknown) {
    if (isOwnershipLost(captureError)) {
      throw captureError;
    }
    captureFailed = true;
    initialCaptureError =
      captureError instanceof Error ? captureError : new Error(String(captureError));
  }

  if (captureFailed) {
    services.logger.error(
      `[executeConfirmPayment] Payment capture failed: ${initialCaptureError?.message}`,
      initialCaptureError?.stack,
    );

    let reconcileOutcome: AuthorizeHoldOutcome;
    try {
      reconcileOutcome = await services.paymentGateway.authorizeHold(
        payment.stripePaymentIntentId,
        control,
      );
    } catch (reconciliationError: unknown) {
      if (isOwnershipLost(reconciliationError)) {
        throw reconciliationError;
      }
      const reconciliationMessage =
        reconciliationError instanceof Error
          ? reconciliationError.message
          : String(reconciliationError);
      services.logger.error(
        `[executeConfirmPayment] Payment capture outcome remains unknown for payment ${payment.id}: ${reconciliationMessage}`,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Stripe capture outcome is unknown. Retry payment confirmation.',
          bookingStatus: 'PROCESSING',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (
      reconcileOutcome.status !== 'captured' &&
      reconcileOutcome.status !== 'authorized' &&
      reconcileOutcome.status !== 'voided'
    ) {
      throw new HttpException(
        {
          success: false,
          error: `Stripe capture outcome is not final (${
            reconcileOutcome.rawStatus || reconcileOutcome.status
          }). Retry payment confirmation.`,
          bookingStatus: 'PROCESSING',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (reconcileOutcome.status !== 'captured') {
      const result = await compensate(services, request, reconcileOutcome.status, {
        kind: 'capture',
        bookingId,
      });
      if (result.kind === 'unconfirmed') {
        throw new HttpException(
          {
            success: false,
            error: `Stripe capture failed: ${initialCaptureError?.message || 'Unknown error'}. Fulfillment order cancellation is unconfirmed; retry confirmation.`,
            bookingStatus: 'PROCESSING',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      if (result.kind === 'succeeded') return result;
      const failureResponse = {
        success: false,
        error: `Stripe capture failed: ${
          initialCaptureError?.message || 'Unknown error'
        }. Duffel order cancelled and hold released.`,
        bookingStatus: result.bookingStatus,
      };
      await services.idempotency.completeSagaKeyAtomic(
        currentOwnership,
        HttpStatus.BAD_GATEWAY,
        failureResponse,
      );

      throw new HttpException(failureResponse, HttpStatus.BAD_GATEWAY);
    }
  }

  await services.idempotency.advanceSagaCheckpoint(currentOwnership, 'captured');

  return { kind: 'captured' };
}
