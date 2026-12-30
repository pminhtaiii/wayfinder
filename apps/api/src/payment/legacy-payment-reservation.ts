import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  GoneException,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CreatePaymentDto } from '@/payment/dto/create-payment.dto';
import { Prisma, PaymentStatus } from '@prisma/client';
import type { ValidatedAncillaryPayment } from '@/payment/ancillary-payment-validation.service';
import { majorUnitsToMinor, authoritativeAmountsEqual } from './payment-terms';

export type PaymentReservation = {
  bookingIntentId: string;
  ancillarySelectionId: string;
  ancillarySelectionVersion: number;
  attemptNumber: number;
  amount: number;
  currency: string;
  validatedAncillary: ValidatedAncillaryPayment;
  intentExpiresAt: string;
  offerExpiresAt: string | null;
  validatedAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidatedService(value: unknown): value is { serviceId: string; quantity: number } {
  return (
    isRecord(value) && typeof value.serviceId === 'string' && typeof value.quantity === 'number'
  );
}

export function readPaymentReservation(
  value: unknown,
  dto: CreatePaymentDto,
): PaymentReservation | undefined {
  if (!isRecord(value) || !isRecord(value.paymentReservation)) {
    return undefined;
  }
  const reservation = value.paymentReservation;
  const validated = reservation.validatedAncillary;
  if (
    typeof reservation.bookingIntentId !== 'string' ||
    reservation.bookingIntentId !== dto.bookingIntentId ||
    typeof reservation.ancillarySelectionId !== 'string' ||
    reservation.ancillarySelectionId !== dto.ancillarySelectionId ||
    typeof reservation.ancillarySelectionVersion !== 'number' ||
    reservation.ancillarySelectionVersion !== dto.ancillarySelectionVersion ||
    typeof reservation.attemptNumber !== 'number' ||
    typeof reservation.amount !== 'number' ||
    typeof reservation.currency !== 'string' ||
    typeof reservation.intentExpiresAt !== 'string' ||
    (reservation.offerExpiresAt !== null && typeof reservation.offerExpiresAt !== 'string') ||
    typeof reservation.validatedAt !== 'string' ||
    !isRecord(validated) ||
    typeof validated.selectionId !== 'string' ||
    validated.selectionId !== dto.ancillarySelectionId ||
    typeof validated.selectionVersion !== 'number' ||
    validated.selectionVersion !== dto.ancillarySelectionVersion ||
    typeof validated.baseAmount !== 'string' ||
    typeof validated.grandTotal !== 'string' ||
    typeof validated.currency !== 'string' ||
    !Array.isArray(validated.services) ||
    !validated.services.every(isValidatedService)
  ) {
    return undefined;
  }

  return {
    bookingIntentId: reservation.bookingIntentId,
    ancillarySelectionId: reservation.ancillarySelectionId,
    ancillarySelectionVersion: reservation.ancillarySelectionVersion,
    attemptNumber: reservation.attemptNumber,
    amount: reservation.amount,
    currency: reservation.currency,
    intentExpiresAt: reservation.intentExpiresAt,
    offerExpiresAt: reservation.offerExpiresAt,
    validatedAt: reservation.validatedAt,
    validatedAncillary: {
      selectionId: validated.selectionId,
      selectionVersion: validated.selectionVersion,
      baseAmount: validated.baseAmount,
      grandTotal: validated.grandTotal,
      currency: validated.currency,
      services: validated.services.map((service) => ({
        serviceId: service.serviceId,
        quantity: service.quantity,
      })),
    },
  };
}

export function reserveLegacyPayment(
  prisma: PrismaService,
  {
    dto,
    idempotencyKey,
    userId,
    requestHash,
    requestPath,
    lockedAt,
    recoveredReservation,
    reuseAttemptNumber,
    validatedAncillary,
    validated,
  }: {
    dto: CreatePaymentDto;
    idempotencyKey: string;
    userId: string;
    requestHash: string;
    requestPath: string;
    lockedAt: Date;
    recoveredReservation?: PaymentReservation;
    reuseAttemptNumber?: number;
    validatedAncillary?: ValidatedAncillaryPayment;
    validated: ValidatedAncillaryPayment | null;
  },
) {
  return prisma.$transaction(async (tx) => {
    interface RawBookingIntent {
      id: string;
      status: string;
      paymentAttemptCount: number;
      confirmedPrice: Prisma.Decimal | string;
      currency: string;
      userId: string;
      currentAncillarySelectionId: string | null;
      ancillaryVersion: number;
      intentExpiresAt: Date;
      offerExpiresAt: Date | null;
    }

    const intents = await tx.$queryRaw<RawBookingIntent[]>`
          SELECT id, status, "paymentAttemptCount", "confirmedPrice", currency, "userId",
                 "currentAncillarySelectionId", "ancillaryVersion", "intentExpiresAt", "offerExpiresAt"
          FROM booking_intents
          WHERE id = ${dto.bookingIntentId}
          FOR UPDATE
        `;

    if (intents.length === 0) {
      throw new NotFoundException('Booking intent not found');
    }

    const txIntent = intents[0];
    if (txIntent.userId !== userId) {
      throw new ForbiddenException('You do not own this booking intent');
    }

    const now = new Date();
    if (txIntent.intentExpiresAt && new Date(txIntent.intentExpiresAt) <= now) {
      throw new GoneException('Booking intent has expired');
    }
    if (txIntent.offerExpiresAt && new Date(txIntent.offerExpiresAt) <= now) {
      throw new GoneException('Offer has expired');
    }

    if (!dto.ancillarySelectionId && txIntent.currentAncillarySelectionId) {
      const seatCount = await tx.seatSelection.count({
        where: { ancillarySelectionId: txIntent.currentAncillarySelectionId },
      });
      const baggageCount = await tx.baggageSelection.count({
        where: { ancillarySelectionId: txIntent.currentAncillarySelectionId },
      });
      if (seatCount > 0 || baggageCount > 0) {
        throw new BadRequestException(
          'Ancillary selections exist but were not included in the payment request',
        );
      }
    }

    if (
      (validatedAncillary &&
        txIntent.status !== 'PENDING' &&
        !(recoveredReservation && txIntent.status === 'AWAITING_PAYMENT')) ||
      (!validatedAncillary &&
        txIntent.status !== 'PENDING' &&
        txIntent.status !== 'AWAITING_PAYMENT')
    ) {
      throw new BadRequestException('Booking intent is not in an allowed status for payment');
    }

    const existingPayment = await tx.payment.findFirst({
      where: {
        idempotencyKey: {
          key: idempotencyKey,
        },
      },
    });

    if (existingPayment) {
      return {
        amount: existingPayment.amount,
        currency: existingPayment.currency.toUpperCase(),
        attemptNumber: existingPayment.attemptNumber,
        payment: existingPayment,
      };
    }

    if (!recoveredReservation && txIntent.paymentAttemptCount >= 2) {
      throw new BadRequestException('Payment attempts exhausted');
    }

    if (
      txIntent.status === 'AWAITING_PAYMENT' &&
      txIntent.paymentAttemptCount > 0 &&
      !recoveredReservation &&
      !reuseAttemptNumber
    ) {
      const previous = await tx.payment.findFirst({
        where: { bookingIntentId: txIntent.id, attemptNumber: txIntent.paymentAttemptCount },
        select: { status: true },
      });
      if (
        previous?.status !== PaymentStatus.FAILED &&
        previous?.status !== PaymentStatus.EXPIRED &&
        previous?.status !== PaymentStatus.CANCELLED
      ) {
        throw new ConflictException('Payment attempt already in progress');
      }
    }

    const nextAttemptCount =
      recoveredReservation?.attemptNumber ?? reuseAttemptNumber ?? txIntent.paymentAttemptCount + 1;
    const amount =
      recoveredReservation?.amount ??
      (validatedAncillary
        ? majorUnitsToMinor(validatedAncillary.grandTotal)
        : majorUnitsToMinor(String(txIntent.confirmedPrice)));
    const currency =
      recoveredReservation?.currency ?? validatedAncillary?.currency ?? txIntent.currency;
    if (validatedAncillary) {
      if (
        txIntent.currentAncillarySelectionId !== validatedAncillary.selectionId ||
        txIntent.ancillaryVersion !== validatedAncillary.selectionVersion
      ) {
        throw new ConflictException({
          code: 'ANCILLARY_VERSION_CONFLICT',
          intentId: dto.bookingIntentId,
          currentVersion: txIntent.ancillaryVersion,
        });
      }
      if (txIntent.currency.toUpperCase() !== validatedAncillary.currency.toUpperCase()) {
        throw new BadRequestException({
          code: 'ANCILLARY_CURRENCY_MISMATCH',
          intentId: dto.bookingIntentId,
        });
      }
      interface RawAncillarySelection {
        id: string;
        status: string;
        currency: string;
        validatedBaseAmount: Prisma.Decimal | string | null;
        validatedGrandTotal: Prisma.Decimal | string | null;
        validationLeaseToken: string | null;
        validationLeaseExpiresAt: Date | null;
        validatedAt: Date | null;
      }
      const selections = await tx.$queryRaw<RawAncillarySelection[]>`
            SELECT id, status, currency, "validatedBaseAmount", "validatedGrandTotal",
                   "validationLeaseToken", "validationLeaseExpiresAt", "validatedAt"
            FROM ancillary_selections
            WHERE id = ${validatedAncillary.selectionId}
              AND "bookingIntentId" = ${dto.bookingIntentId}
              AND version = ${validatedAncillary.selectionVersion}
            FOR UPDATE
          `;
      const selection = selections[0];
      const validatedAtTime = selection?.validatedAt
        ? new Date(selection.validatedAt).getTime()
        : 0;
      if (
        selections.length !== 1 ||
        selection.status !== 'VALIDATED' ||
        Date.now() - validatedAtTime > 60_000 ||
        selection.currency.toUpperCase() !== validatedAncillary.currency.toUpperCase() ||
        !authoritativeAmountsEqual(selection.validatedBaseAmount, validatedAncillary.baseAmount) ||
        !authoritativeAmountsEqual(selection.validatedGrandTotal, validatedAncillary.grandTotal) ||
        selection.validationLeaseToken !== null ||
        selection.validationLeaseExpiresAt !== null
      ) {
        throw new ConflictException({
          code: 'ANCILLARY_VERSION_CONFLICT',
          intentId: dto.bookingIntentId,
          currentVersion: txIntent.ancillaryVersion,
        });
      }

      if (!recoveredReservation) {
        const reservation: PaymentReservation = {
          bookingIntentId: dto.bookingIntentId,
          ancillarySelectionId: validatedAncillary.selectionId,
          ancillarySelectionVersion: validatedAncillary.selectionVersion,
          attemptNumber: nextAttemptCount,
          amount,
          currency,
          validatedAncillary,
          intentExpiresAt: txIntent.intentExpiresAt
            ? new Date(txIntent.intentExpiresAt).toISOString()
            : new Date(Date.now() + 600000).toISOString(),
          offerExpiresAt: txIntent.offerExpiresAt
            ? new Date(txIntent.offerExpiresAt).toISOString()
            : null,
          validatedAt: selection.validatedAt
            ? new Date(selection.validatedAt).toISOString()
            : new Date().toISOString(),
        };
        const reserved = await tx.$executeRaw`
              WITH reserved_key AS (
                UPDATE idempotency_keys
                SET "requestParams" = jsonb_build_object(
                  'paymentReservation',
                  ${reservation}::jsonb
                )
                WHERE "key" = ${idempotencyKey}
                  AND "requestHash" = ${requestHash}
                  AND "customerId" = ${userId}
                  AND "requestPath" = ${requestPath}
                  AND "lockedAt" = ${lockedAt}
                RETURNING id
              )
              UPDATE booking_intents
              SET "paymentAttemptCount" = ${nextAttemptCount}, status = 'AWAITING_PAYMENT'
              WHERE id = ${dto.bookingIntentId}
                AND EXISTS (SELECT 1 FROM reserved_key)
            `;
        if (reserved !== 1) {
          throw new ConflictException('Payment reservation ownership was lost');
        }
      }
    } else {
      if (!recoveredReservation) {
        await tx.$executeRaw`
              UPDATE booking_intents
              SET "paymentAttemptCount" = ${nextAttemptCount}, status = 'AWAITING_PAYMENT'
              WHERE id = ${dto.bookingIntentId}
            `;
      }
    }

    if (validated) {
      if (
        txIntent.currentAncillarySelectionId !== validated.selectionId ||
        txIntent.ancillaryVersion !== validated.selectionVersion
      ) {
        throw new ConflictException({
          code: 'ANCILLARY_VERSION_CONFLICT',
          intentId: dto.bookingIntentId,
          currentVersion: txIntent.ancillaryVersion,
          message:
            'Ancillary selection was updated after validation. Please revalidate before payment.',
        });
      }
    }

    return {
      amount,
      currency,
      attemptNumber: nextAttemptCount,
    };
  });
}
