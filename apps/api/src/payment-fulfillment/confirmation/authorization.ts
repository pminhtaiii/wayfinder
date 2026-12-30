import { BadRequestException, ConflictException } from '@nestjs/common';
import { enforceTransition } from '@/payment/payment-state-machine';
import { writeConfirmation } from './types';
import type { BookingConfirmation, ConfirmationServices, BoundPayment } from './types';

export async function authorizePayment(
  services: ConfirmationServices,
  request: BookingConfirmation,
): Promise<BoundPayment> {
  const { ownership: currentOwnership, control, userId } = request;
  let payment = request.payment;
  const authOutcome = await services.paymentGateway.authorizeHold(
    payment.stripePaymentIntentId,
    control,
  );

  if (authOutcome.status === 'authorized') {
    if (payment.status === 'CREATED') {
      enforceTransition(payment.status, 'AUTHORIZED');
      await services.idempotency.assertOwned(currentOwnership);

      const paymentId = payment.id;
      const previousStatus = payment.status;
      const authorizedAmount = payment.amount;

      await writeConfirmation(services, request, async (tx) => {
        const updateResult = await tx.payment.updateMany({
          where: { id: paymentId, status: 'CREATED' },
          data: { status: 'AUTHORIZED' },
        });
        if (updateResult.count === 0) {
          throw new ConflictException(
            `Payment ${paymentId} status is no longer CREATED; cannot transition to AUTHORIZED`,
          );
        }
        await tx.paymentEvent.create({
          data: {
            paymentId,
            eventType: 'payment_authorized',
            previousStatus,
            newStatus: 'AUTHORIZED',
            amount: authorizedAmount,
            source: 'API',
            createdBy: userId,
          },
        });
      });

      payment = { ...payment, status: 'AUTHORIZED' };

      await services.auditService.createLog(services.prisma, {
        userId,
        action: 'payment_authorized',
        resourceType: 'Payment',
        resourceId: payment.id,
        metadata: { stripePaymentIntentId: payment.stripePaymentIntentId },
      });
    }
  } else if (authOutcome.status !== 'captured') {
    throw new BadRequestException(
      `Stripe PaymentIntent is in invalid status: ${authOutcome.rawStatus || authOutcome.status}`,
    );
  }

  await services.idempotency.advanceSagaCheckpoint(currentOwnership, 'stripe_authorized');

  return payment;
}
