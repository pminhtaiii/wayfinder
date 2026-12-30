import {
  Logger,
  NotFoundException,
  ConflictException,
  InternalServerErrorException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';
import { CreatePaymentDto } from '@/payment/dto/create-payment.dto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import type { ValidatedAncillaryPayment } from '@/payment/ancillary-payment-validation.service';
import { reserveLegacyPayment } from './legacy-payment-reservation';

export async function dispatchLegacyPayment(
  {
    prisma,
    stripeService,
    auditService,
    idempotencyService,
    logger,
  }: {
    prisma: PrismaService;
    stripeService: StripeService;
    auditService: AuditService;
    idempotencyService: PaymentIdempotencyService;
    logger: Logger;
  },
  {
    dto,
    idempotencyKey,
    userId,
    ipAddress,
    result,
    validatedAncillary,
    boundPaymentReplay,
  }: {
    dto: CreatePaymentDto;
    idempotencyKey: string;
    userId: string;
    ipAddress: string;
    result: Awaited<ReturnType<typeof reserveLegacyPayment>>;
    validatedAncillary?: ValidatedAncillaryPayment;
    boundPaymentReplay: boolean;
  },
): Promise<PaymentResponseDto> {
  let paymentIntent: Awaited<ReturnType<StripeService['createPaymentIntent']>> | undefined =
    undefined;
  let paymentRecord: unknown = null;
  try {
    // 3. Lazy create Stripe Customer
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, stripeCustomerId: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    let stripeCustomerId = user.stripeCustomerId;
    if (!stripeCustomerId) {
      const customer = await stripeService.createCustomer(
        user.email,
        undefined,
        `customer-create:${userId}`,
      );
      stripeCustomerId = customer.id;

      const updateResult = await prisma.user.updateMany({
        where: {
          id: userId,
          stripeCustomerId: null,
        },
        data: {
          stripeCustomerId,
        },
      });

      if (updateResult.count === 0) {
        const refreshedUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { stripeCustomerId: true },
        });
        stripeCustomerId = refreshedUser?.stripeCustomerId || stripeCustomerId;
      }
    }

    // 4. Create Stripe PaymentIntent
    const amountInCents = result.amount;
    const stripeMetadata: Record<string, string> =
      validatedAncillary || boundPaymentReplay
        ? {
            bookingIntentId: dto.bookingIntentId,
            ancillarySelectionId: validatedAncillary?.selectionId ?? dto.ancillarySelectionId!,
            ancillarySelectionVersion: String(
              validatedAncillary?.selectionVersion ?? dto.ancillarySelectionVersion,
            ),
          }
        : { bookingIntentId: dto.bookingIntentId };
    paymentIntent = await stripeService.createPaymentIntent(
      amountInCents,
      result.currency,
      stripeCustomerId,
      stripeMetadata,
      `${idempotencyKey}-stripe-intent`,
      dto.paymentMethodId,
      dto.saveCard ? 'off_session' : undefined,
    );

    // 5. Create Payment record in DB
    let payment;
    if (validatedAncillary) {
      payment = await prisma.$transaction(async (tx) => {
        interface ShortBookingIntent {
          currentAncillarySelectionId: string | null;
          ancillaryVersion: number | null;
        }
        const lockedIntents = await tx.$queryRaw<ShortBookingIntent[]>`
            SELECT "currentAncillarySelectionId", "ancillaryVersion"
            FROM booking_intents
            WHERE id = ${dto.bookingIntentId}
            FOR UPDATE
          `;
        const lockedIntent = lockedIntents[0];
        if (
          !lockedIntent ||
          lockedIntent.currentAncillarySelectionId !== validatedAncillary.selectionId ||
          lockedIntent.ancillaryVersion !== validatedAncillary.selectionVersion
        ) {
          throw new ConflictException({
            code: 'ANCILLARY_VERSION_CONFLICT',
            intentId: dto.bookingIntentId,
            currentVersion: lockedIntent?.ancillaryVersion ?? 0,
          });
        }
        const existingPayment = await tx.payment.findFirst({
          where: {
            idempotencyKey: { key: idempotencyKey },
          },
        });
        if (existingPayment) {
          return existingPayment;
        }

        const bound = await tx.ancillarySelection.updateMany({
          where: {
            id: validatedAncillary.selectionId,
            bookingIntentId: dto.bookingIntentId,
            version: validatedAncillary.selectionVersion,
            status: 'VALIDATED',
            currency: validatedAncillary.currency,
            validatedBaseAmount: validatedAncillary.baseAmount,
            validatedGrandTotal: validatedAncillary.grandTotal,
          },
          data: { status: 'PAYMENT_BOUND' },
        });
        if (bound.count !== 1) {
          throw new ConflictException({
            code: 'ANCILLARY_VERSION_CONFLICT',
            intentId: dto.bookingIntentId,
            currentVersion: validatedAncillary.selectionVersion,
          });
        }

        const keyRecord = await tx.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
          select: { id: true },
        });
        if (!keyRecord) {
          throw new InternalServerErrorException('Idempotency key record not found');
        }

        const created = await tx.payment.create({
          data: {
            bookingIntentId: dto.bookingIntentId,
            ancillarySelectionId: validatedAncillary.selectionId,
            ancillarySelectionVersion: validatedAncillary.selectionVersion,
            attemptNumber: result.attemptNumber,
            idempotencyKeyId: keyRecord.id,
            stripePaymentIntentId: paymentIntent!.id,
            stripeCustomerId,
            amount: amountInCents,
            currency: result.currency.toLowerCase(),
            status: 'CREATED',
          },
        });

        const eventTx = tx.paymentEvent ? tx : prisma;
        await eventTx.paymentEvent.create({
          data: {
            paymentId: created.id,
            eventType: 'payment_created',
            previousStatus: 'CREATED',
            newStatus: 'CREATED',
            amount: amountInCents,
            source: 'API',
            createdBy: userId,
            metadata: {
              bookingIntentId: dto.bookingIntentId,
              ancillarySelectionId: validatedAncillary.selectionId,
              ancillarySelectionVersion: validatedAncillary.selectionVersion,
              serviceCount: validatedAncillary.services.length,
              serviceQuantity: validatedAncillary.services.reduce(
                (total, service) => total + service.quantity,
                0,
              ),
              baseAmount: validatedAncillary.baseAmount,
              grandTotal: validatedAncillary.grandTotal,
              currency: validatedAncillary.currency,
            },
          },
        });

        await auditService.createLog(tx, {
          userId,
          action: 'payment_created',
          resourceType: 'Payment',
          resourceId: created.id,
          ipAddress,
          metadata: {
            bookingIntentId: dto.bookingIntentId,
            amount: amountInCents,
            attemptNumber: result.attemptNumber,
            ancillarySelectionId: validatedAncillary.selectionId,
            ancillarySelectionVersion: validatedAncillary.selectionVersion,
            serviceCount: validatedAncillary.services.length,
            serviceQuantity: validatedAncillary.services.reduce(
              (total, service) => total + service.quantity,
              0,
            ),
            baseAmount: validatedAncillary.baseAmount,
            grandTotal: validatedAncillary.grandTotal,
            currency: validatedAncillary.currency,
          },
        });

        return created;
      });
    } else if ('payment' in result && result.payment) {
      payment = result.payment;
    } else {
      payment = await prisma.$transaction(async (tx) => {
        const keyRecord = await tx.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
          select: { id: true },
        });
        if (!keyRecord) {
          throw new InternalServerErrorException('Idempotency key record not found');
        }

        const existingPayment = await tx.payment.findFirst({
          where: {
            idempotencyKeyId: keyRecord.id,
          },
        });

        if (existingPayment) {
          return existingPayment;
        }

        const created = await tx.payment.create({
          data: {
            bookingIntentId: dto.bookingIntentId,
            attemptNumber: result.attemptNumber,
            idempotencyKeyId: keyRecord.id,
            stripePaymentIntentId: paymentIntent!.id,
            stripeCustomerId,
            amount: amountInCents,
            currency: result.currency.toLowerCase(),
            status: 'CREATED',
          },
        });

        const eventTx = tx.paymentEvent ? tx : prisma;
        await eventTx.paymentEvent.create({
          data: {
            paymentId: created.id,
            eventType: 'payment_created',
            previousStatus: 'CREATED',
            newStatus: 'CREATED',
            amount: amountInCents,
            source: 'API',
            createdBy: userId,
          },
        });

        await auditService.createLog(tx, {
          userId,
          action: 'payment_created',
          resourceType: 'Payment',
          resourceId: created.id,
          ipAddress,
          metadata: {
            bookingIntentId: dto.bookingIntentId,
            amount: amountInCents,
            attemptNumber: result.attemptNumber,
          },
        });

        return created;
      });
    }

    paymentRecord = payment;

    // 7. Update recovery point and complete idempotency key
    await idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');

    const responseBody = {
      paymentId: payment.id,
      clientSecret: paymentIntent.client_secret || '',
      status: payment.status,
    };

    await idempotencyService.completeKey(idempotencyKey, HttpStatus.CREATED, responseBody);

    return responseBody;
  } catch (error) {
    if (paymentIntent?.id && !paymentRecord) {
      try {
        await stripeService.cancelPaymentIntent(paymentIntent.id);
      } catch (cancelErr) {
        logger.error(
          `Failed to cancel Stripe PaymentIntent ${paymentIntent.id} after createPayment error: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
        );
      }
    }
    throw error;
  }
}
