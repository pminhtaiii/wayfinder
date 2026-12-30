import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  GoneException,
  InternalServerErrorException,
  HttpStatus,
  Optional,
  Inject,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';
import { CreatePaymentDto } from '@/payment/dto/create-payment.dto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { Prisma, PaymentStatus } from '@prisma/client';
import { toPublicPaymentStatus } from '@shared/types/payment.types';
import { AncillaryPaymentValidationService } from '@/payment/ancillary-payment-validation.service';
import { ProviderOperationService, type ProviderOperationRef, type ProviderAttemptRef } from '@/payment-fulfillment/provider-operation.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from '@/payment-fulfillment/fulfillment-workflow.repository';
import {
  PAYMENT_GATEWAY_PORT,
  type PaymentGatewayPort,
  type CreatePaymentIntentInput,
  type CreatePaymentIntentOutcome,
  type PortInvocationControl,
  type StripeIntentObservation,
} from '@/payment-fulfillment/ports';
import type { ValidatedAncillaryPayment } from '@/payment/ancillary-payment-validation.service';

function majorUnitsToMinorBigInt(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
  if (!match) {
    throw new BadRequestException('Invalid authoritative payment amount');
  }

  const fractional = (match[2] ?? '').padEnd(2, '0');
  return BigInt(match[1]) * 100n + BigInt(fractional || '0');
}

function majorUnitsToMinor(amount: string): number {
  const minor = majorUnitsToMinorBigInt(amount);
  if (minor > 2_147_483_647n) {
    throw new BadRequestException('Authoritative payment amount is too large');
  }

  return parseInt(minor.toString(), 10);
}

function authoritativeAmountsEqual(
  persisted: Prisma.Decimal | string | null,
  validated: string,
): boolean {
  if (persisted === null) {
    return false;
  }

  try {
    return majorUnitsToMinorBigInt(String(persisted)) === majorUnitsToMinorBigInt(validated);
  } catch {
    return false;
  }
}

type PaymentReservation = {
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

function readPaymentReservation(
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

function isValidClientSecretForIntent(clientSecret: unknown, intentId: string | null): boolean {
  if (typeof clientSecret !== 'string' || typeof intentId !== 'string') {
    return false;
  }
  const trimmedSecret = clientSecret.trim();
  const trimmedId = intentId.trim();
  if (!trimmedId.startsWith('pi_') || trimmedSecret.length === 0) {
    return false;
  }
  const prefix = `${trimmedId}_secret_`;
  if (!trimmedSecret.startsWith(prefix)) {
    return false;
  }
  const secretPart = trimmedSecret.slice(prefix.length);
  return /^[A-Za-z0-9_-]+$/.test(secretPart);
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly idempotencyService: PaymentIdempotencyService,
    private readonly auditService: AuditService,
    @Optional()
    private readonly ancillaryPaymentValidation?: AncillaryPaymentValidationService,
    @Optional()
    private readonly providerOperationService?: ProviderOperationService,
    @Optional()
    private readonly workflowRepository?: FulfillmentWorkflowRepository,
    @Inject(PAYMENT_GATEWAY_PORT)
    @Optional()
    private readonly paymentGateway?: PaymentGatewayPort,
  ) {}

  /**
   * Core Payment Pipeline: Create & Authorize
   */
  async createPayment(
    dto: CreatePaymentDto,
    idempotencyKey: string,
    userId: string,
    ipAddress: string,
  ): Promise<PaymentResponseDto> {
    // 0. Preflight read-only validation before any financial dispatch or reservation
    const preflightIntent = await this.prisma.bookingIntent.findUnique({
      where: { id: dto.bookingIntentId },
      select: {
        id: true,
        status: true,
        paymentAttemptCount: true,
        confirmedPrice: true,
        currency: true,
        userId: true,
        currentAncillarySelectionId: true,
        ancillaryVersion: true,
        intentExpiresAt: true,
        offerExpiresAt: true,
      },
    });

    if (!preflightIntent) {
      throw new NotFoundException('Booking intent not found');
    }

    if (preflightIntent.userId !== userId) {
      throw new ForbiddenException('You do not own this booking intent');
    }

    // Replay only a completed request in this exact scope. New requests must
    // still pass read-only validation before acquiring an idempotency lock.
    const requestHash = this.idempotencyService.computeHash(dto);
    const requestPath = '/api/bookings/payment/create';
    const existingKey = await this.prisma.idempotencyKey?.findUnique({
      where: { key: idempotencyKey },
    });
    const matchesRequest =
      existingKey?.customerId === userId &&
      existingKey.requestPath === requestPath &&
      existingKey.requestHash === requestHash;
    let pendingReplay: PaymentResponseDto | undefined;
    if (matchesRequest && existingKey.responseBody != null) {
      const replay: PaymentResponseDto = typeof existingKey.responseBody === 'string'
        ? JSON.parse(existingKey.responseBody)
        : existingKey.responseBody as unknown as PaymentResponseDto;
      if (replay.status !== 'PENDING' || !replay.paymentId) return replay;
      // A pending receipt can outlive the reservation. Only resume the same
      // enrolled payment after creation, never dispatch a fresh attempt.
      const payment = await this.prisma.payment.findUnique({
        where: { id: replay.paymentId },
        select: { bookingIntentId: true, fulfillmentWorkflowId: true, status: true },
      });
      if (!payment?.fulfillmentWorkflowId || payment.bookingIntentId !== dto.bookingIntentId ||
          payment.status !== PaymentStatus.CREATED) return replay;
      pendingReplay = replay;
    }

    if (preflightIntent.status !== 'PENDING' && preflightIntent.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException('Booking intent is not in an allowed status for payment');
    }

    const preflightNow = new Date();
    if (preflightIntent.intentExpiresAt && new Date(preflightIntent.intentExpiresAt) <= preflightNow) {
      throw new GoneException('Booking intent has expired');
    }
    if (preflightIntent.offerExpiresAt && new Date(preflightIntent.offerExpiresAt) <= preflightNow) {
      throw new GoneException('Offer has expired');
    }

    if (!dto.ancillarySelectionId && preflightIntent.currentAncillarySelectionId) {
      const seatCount = await this.prisma.seatSelection?.count({
        where: { ancillarySelectionId: preflightIntent.currentAncillarySelectionId },
      });
      const baggageCount = await this.prisma.baggageSelection?.count({
        where: { ancillarySelectionId: preflightIntent.currentAncillarySelectionId },
      });
      if ((seatCount && seatCount > 0) || (baggageCount && baggageCount > 0)) {
        throw new BadRequestException(
          'Ancillary selections exist but were not included in the payment request',
        );
      }
    }

    // A legacy reservation already owns its attempt number and Stripe key.
    // Only start a new workflow before the first attempt, regardless of rollout.
    const isEnrolled =
      (process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY === 'true' &&
        preflightIntent.paymentAttemptCount === 0) ||
      Boolean(await this.prisma.fulfillmentWorkflow?.findUnique({
        where: { bookingIntentId: dto.bookingIntentId },
        select: { id: true },
      }));

    // Enrolled payments must never fall back to legacy dispatch during rollback.
    if (isEnrolled) {
      return await this.executeEnrolledPayment(
        dto,
        idempotencyKey,
        userId,
        ipAddress,
        preflightIntent,
        pendingReplay,
      );
    }
    if (pendingReplay) return pendingReplay;

    let paymentIntent: Awaited<ReturnType<StripeService['createPaymentIntent']>> | undefined =
      undefined;
    let paymentRecord: unknown = null;
    try {
      let validatedAncillary: ValidatedAncillaryPayment | undefined;
      let recoveredReservation: PaymentReservation | undefined;
      let reuseAttemptNumber: number | undefined;
      let boundPaymentReplay = false;
      if (dto.ancillarySelectionId !== undefined || dto.ancillarySelectionVersion !== undefined) {
        if (dto.ancillarySelectionId === undefined || dto.ancillarySelectionVersion === undefined) {
          throw new BadRequestException(
            'Ancillary selection ID and version must be provided together',
          );
        }
        if (!this.ancillaryPaymentValidation) {
          throw new InternalServerErrorException('Ancillary payment validation is unavailable');
        }
        const boundPayment = await this.prisma.payment?.findFirst({
          where: {
            bookingIntentId: dto.bookingIntentId,
            ancillarySelectionId: dto.ancillarySelectionId,
            ancillarySelectionVersion: dto.ancillarySelectionVersion,
            idempotencyKey: {
              key: idempotencyKey,
              customerId: userId,
            },
          },
          select: {
            bookingIntentId: true,
            ancillarySelectionId: true,
            ancillarySelectionVersion: true,
          },
        });
        boundPaymentReplay =
          boundPayment?.bookingIntentId === dto.bookingIntentId &&
          boundPayment.ancillarySelectionId === dto.ancillarySelectionId &&
          boundPayment.ancillarySelectionVersion === dto.ancillarySelectionVersion;
        if (!boundPaymentReplay) {
          if (matchesRequest) {
            recoveredReservation = readPaymentReservation(existingKey.requestParams, dto);
          }
          if (recoveredReservation) {
            const nowTime = Date.now();
            const validatedTime = new Date(recoveredReservation.validatedAt).getTime();
            const intentExpiresTime = new Date(recoveredReservation.intentExpiresAt).getTime();
            const offerExpiresTime = recoveredReservation.offerExpiresAt
              ? new Date(recoveredReservation.offerExpiresAt).getTime()
              : null;

            const isStale =
              nowTime - validatedTime > 60_000 ||
              intentExpiresTime <= nowTime ||
              (offerExpiresTime !== null && offerExpiresTime <= nowTime);

            if (isStale) {
              reuseAttemptNumber = recoveredReservation.attemptNumber;
              recoveredReservation = undefined;
            }
          }
          if (!recoveredReservation) {
            validatedAncillary = await this.ancillaryPaymentValidation.validateForPayment({
              userId,
              bookingIntentId: dto.bookingIntentId,
              ancillarySelectionId: dto.ancillarySelectionId,
              ancillarySelectionVersion: dto.ancillarySelectionVersion,
            });
          }
        }
      }

      // 1. Check/acquire the request idempotency key
      const idempotency = await this.idempotencyService.acquireOrReplay(
        idempotencyKey,
        requestHash,
        userId,
        requestPath,
      );

      if (idempotency.status === 'replay') {
        return JSON.parse(idempotency.responseBody);
      }

      if (recoveredReservation) {
        const acquiredKey = await this.prisma.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
        });
        if (
          acquiredKey?.requestHash !== requestHash ||
          acquiredKey.customerId !== userId ||
          acquiredKey.requestPath !== requestPath
        ) {
          throw new ConflictException('Payment reservation is no longer available');
        }
        recoveredReservation = readPaymentReservation(acquiredKey.requestParams, dto);
        if (!recoveredReservation) {
          throw new ConflictException('Payment reservation is no longer available');
        }
        validatedAncillary = recoveredReservation.validatedAncillary;
      }

      const intent = preflightIntent;
      const targetAncillarySelectionId =
        dto.ancillarySelectionId || intent.currentAncillarySelectionId;
      const targetAncillarySelectionVersion =
        dto.ancillarySelectionVersion ?? intent.ancillaryVersion;

      let validated: Awaited<
        ReturnType<AncillaryPaymentValidationService['validateForPayment']>
      > | null = null;
      let amountInCents: number;

      if (
        targetAncillarySelectionId &&
        targetAncillarySelectionVersion !== null &&
        targetAncillarySelectionVersion !== undefined &&
        targetAncillarySelectionVersion > 0
      ) {
        if (
          validatedAncillary &&
          validatedAncillary.selectionId === targetAncillarySelectionId &&
          validatedAncillary.selectionVersion === targetAncillarySelectionVersion
        ) {
          validated = validatedAncillary;
        } else if (!boundPaymentReplay) {
          if (!this.ancillaryPaymentValidation) {
            throw new BadRequestException('Ancillary payment validation service is not available');
          }
          validated = await this.ancillaryPaymentValidation.validateForPayment({
            userId,
            bookingIntentId: dto.bookingIntentId,
            ancillarySelectionId: targetAncillarySelectionId,
            ancillarySelectionVersion: targetAncillarySelectionVersion,
          });
        }
        if (validated) {
          amountInCents = Math.round(Number(validated.grandTotal) * 100);
        } else {
          amountInCents = 0; // Will be set from existing payment
        }
      } else {
        amountInCents = Math.round(Number(intent.confirmedPrice) * 100);
      }

      const result = await this.prisma.$transaction(async (tx) => {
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
          recoveredReservation?.attemptNumber ??
          reuseAttemptNumber ??
          txIntent.paymentAttemptCount + 1;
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
            !authoritativeAmountsEqual(
              selection.validatedBaseAmount,
              validatedAncillary.baseAmount,
            ) ||
            !authoritativeAmountsEqual(
              selection.validatedGrandTotal,
              validatedAncillary.grandTotal,
            ) ||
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
                  AND "lockedAt" = ${idempotency.lockedAt}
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

      // 3. Lazy create Stripe Customer
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, stripeCustomerId: true },
      });

      if (!user) {
        throw new NotFoundException('User not found');
      }

      let stripeCustomerId = user.stripeCustomerId;
      if (!stripeCustomerId) {
        const customer = await this.stripeService.createCustomer(
          user.email,
          undefined,
          `customer-create:${userId}`,
        );
        stripeCustomerId = customer.id;

        const updateResult = await this.prisma.user.updateMany({
          where: {
            id: userId,
            stripeCustomerId: null,
          },
          data: {
            stripeCustomerId,
          },
        });

        if (updateResult.count === 0) {
          const refreshedUser = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { stripeCustomerId: true },
          });
          stripeCustomerId = refreshedUser?.stripeCustomerId || stripeCustomerId;
        }
      }

      // 4. Create Stripe PaymentIntent
      amountInCents = result.amount;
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
      paymentIntent = await this.stripeService.createPaymentIntent(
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
        payment = await this.prisma.$transaction(async (tx) => {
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

          const eventTx = tx.paymentEvent ? tx : this.prisma;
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

          await this.auditService.createLog(tx, {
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
        payment = await this.prisma.$transaction(async (tx) => {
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

          const eventTx = tx.paymentEvent ? tx : this.prisma;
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

          await this.auditService.createLog(tx, {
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
      await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');

      const responseBody = {
        paymentId: payment.id,
        clientSecret: paymentIntent.client_secret || '',
        status: payment.status,
      };

      await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.CREATED, responseBody);

      return responseBody;
    } catch (error) {
      if (paymentIntent?.id && !paymentRecord) {
        try {
          await this.stripeService.cancelPaymentIntent(paymentIntent.id);
        } catch (cancelErr) {
          this.logger.error(
            `Failed to cancel Stripe PaymentIntent ${paymentIntent.id} after createPayment error: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
          );
        }
      }
      this.logger.error(
        `Error in createPayment: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  private async executeEnrolledPayment(
    dto: CreatePaymentDto,
    idempotencyKey: string,
    userId: string,
    ipAddress: string,
    intent: {
      id: string;
      status: string;
      userId: string;
      confirmedPrice: Prisma.Decimal | string;
      currency: string;
      currentAncillarySelectionId: string | null;
      ancillaryVersion: number | null;
      intentExpiresAt: Date | null;
      offerExpiresAt: Date | null;
    },
    pendingReplay?: PaymentResponseDto,
  ): Promise<PaymentResponseDto> {
    if (!this.workflowRepository || !this.providerOperationService || !this.paymentGateway) {
      throw new InternalServerErrorException('Enrolled payment workflow dependencies unavailable');
    }

    const requestHash = this.idempotencyService.computeHash(dto);
    const requestPath = '/api/bookings/payment/create';

    let validatedAncillary: ValidatedAncillaryPayment | undefined;
    let boundAmount: number | undefined;
    if (dto.ancillarySelectionId !== undefined || dto.ancillarySelectionVersion !== undefined) {
      if (dto.ancillarySelectionId === undefined || dto.ancillarySelectionVersion === undefined) {
        throw new BadRequestException('Ancillary selection ID and version must be provided together');
      }
      if (intent.status === 'AWAITING_PAYMENT') {
        // A different HTTP key may resume the same immutable reservation. Repricing
        // a payment-bound selection would mutate the terms of a possible charge.
        const bound = await this.prisma.ancillarySelection.findFirst({
          where: {
            id: dto.ancillarySelectionId,
            bookingIntentId: dto.bookingIntentId,
            version: dto.ancillarySelectionVersion,
            status: 'PAYMENT_BOUND',
            currency: intent.currency,
          },
          select: { validatedGrandTotal: true },
        });
        if (
          !bound?.validatedGrandTotal ||
          dto.ancillarySelectionId !== intent.currentAncillarySelectionId ||
          dto.ancillarySelectionVersion !== intent.ancillaryVersion
        ) throw new ConflictException('Payment reservation terms changed');
        boundAmount = majorUnitsToMinor(String(bound.validatedGrandTotal));
      } else {
        if (!this.ancillaryPaymentValidation) {
          throw new InternalServerErrorException('Ancillary payment validation is unavailable');
        }
        validatedAncillary = await this.ancillaryPaymentValidation.validateForPayment({
          userId,
          bookingIntentId: dto.bookingIntentId,
          ancillarySelectionId: dto.ancillarySelectionId,
          ancillarySelectionVersion: dto.ancillarySelectionVersion,
        });
      }
    }

    // Completed pending receipts have already passed the scope and hash checks.
    if (!pendingReplay) {
      const idempotency = await this.idempotencyService.acquireOrReplay(
        idempotencyKey,
        requestHash,
        userId,
        requestPath,
      );
      if (idempotency.status === 'replay') {
        return JSON.parse(idempotency.responseBody);
      }
    }

    // 2. Acquire claim on durable workflow
    const acquiredClaim = await this.workflowRepository.acquireClaim(dto.bookingIntentId, {
      kind: 'SAGA',
      actorId: 'payment-service',
    });

    if (!acquiredClaim) {
      if (pendingReplay) return pendingReplay;
      const existingWf = await this.prisma.fulfillmentWorkflow.findUnique({
        where: { bookingIntentId: dto.bookingIntentId },
        select: { id: true, bookingIntentId: true, currentPaymentId: true },
      });

      if (
        existingWf &&
        existingWf.bookingIntentId === dto.bookingIntentId &&
        existingWf.currentPaymentId
      ) {
        const existingPayment = await this.prisma.payment.findUnique({
          where: { id: existingWf.currentPaymentId },
          select: { id: true, bookingIntentId: true, fulfillmentWorkflowId: true },
        });

        if (
          existingPayment &&
          existingPayment.bookingIntentId === dto.bookingIntentId &&
          existingPayment.fulfillmentWorkflowId === existingWf.id &&
          intent.userId === userId
        ) {
          const pendingResponse: PaymentResponseDto = {
            paymentId: existingPayment.id,
            clientSecret: '',
            status: 'PENDING',
          };
          await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
          return pendingResponse;
        }
      }

      throw new ConflictException('Workflow is currently locked by another operation');
    }

    let claim: WorkflowClaim = acquiredClaim;
    let claimLost = false;
    let claimReleased = false;

    // Serialized renewal promise chain ensuring no interval overwrite and leak-free awaiting
    let renewalChain: Promise<void> = Promise.resolve();
    let timerSuspended = false;

    const triggerRenewal = (): Promise<void> => {
      if (claimLost || claimReleased || timerSuspended || !this.workflowRepository) {
        return Promise.resolve();
      }
      const doRenew = async (): Promise<void> => {
        if (claimLost || claimReleased || !this.workflowRepository) {
          return;
        }
        try {
          const renewed = await this.workflowRepository.renewClaim(claim);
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
      if (claimLost || claimReleased || !this.workflowRepository) {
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
      if (claimLost || !this.workflowRepository) {
        return false;
      }
      return await this.workflowRepository.releaseClaim(claim);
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
        await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
        await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
        return pendingResponse;
      }
      return null;
    };

    try {
      // 3. User & Stripe customer ID
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, stripeCustomerId: true },
      });
      if (!user) {
        throw new NotFoundException('User not found');
      }

      let stripeCustomerId = user.stripeCustomerId;
      if (!stripeCustomerId) {
        if (pendingReplay) return pendingReplay;
        const customer = await this.stripeService.createCustomer(
          user.email,
          undefined,
          `customer-create:${userId}`,
        );
        timerSuspended = true;
        await settleRenewals();
        if (claimLost) {
          await safeRelease();
          const existingWf = await this.prisma.fulfillmentWorkflow.findUnique({
            where: { bookingIntentId: dto.bookingIntentId },
            select: { currentPaymentId: true },
          });
          if (existingWf?.currentPaymentId) {
            const pendingResponse: PaymentResponseDto = {
              paymentId: existingWf.currentPaymentId,
              clientSecret: '',
              status: 'PENDING',
            };
            await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
            await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
            return pendingResponse;
          }
          throw new ConflictException('Workflow claim lease expired during customer creation');
        }
        stripeCustomerId = customer.id;
        const customerWriteResult = await this.workflowRepository.runFencedTransaction(claim, async (tx) => {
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
        });

        if (customerWriteResult.kind !== 'APPLIED') {
          claimLost = true;
          await safeRelease();
          const existingWf = await this.prisma.fulfillmentWorkflow.findUnique({
            where: { bookingIntentId: dto.bookingIntentId },
            select: { currentPaymentId: true },
          });
          if (existingWf?.currentPaymentId) {
            const pendingResponse: PaymentResponseDto = {
              paymentId: existingWf.currentPaymentId,
              clientSecret: '',
              status: 'PENDING',
            };
            await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
            await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
            return pendingResponse;
          }
          throw new ConflictException('Workflow claim lease expired during customer creation');
        }

        timerSuspended = false;
      }

      const [keyRecord, currentWf] = await Promise.all([
        this.prisma.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
          select: { id: true },
        }),
        this.prisma.fulfillmentWorkflow.findUnique({
          where: { bookingIntentId: dto.bookingIntentId },
          select: { id: true, currentPaymentId: true },
        }),
      ]);
      if (!keyRecord) {
        throw new InternalServerErrorException('Idempotency key record not found');
      }

      const amountInCents = validatedAncillary
        ? majorUnitsToMinor(validatedAncillary.grandTotal)
        : boundAmount ?? majorUnitsToMinor(String(intent.confirmedPrice));
      const currency = (validatedAncillary?.currency ?? intent.currency).toLowerCase();

      // Finding 4 & 6: Derive allowed sequence (1 or 2) from durable state
      let targetAttemptNumber: 1 | 2 = 1;
      if (pendingReplay && currentWf?.currentPaymentId !== pendingReplay.paymentId) return pendingReplay;
      if (currentWf?.currentPaymentId) {
        const priorPayment = await this.prisma.payment.findUnique({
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
            const priorOp = await this.prisma.providerOperation.findUnique({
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
      const { paymentId, operation, preparedAttempt } = await this.providerOperationService.reservePaymentAndIntentCreate(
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
            if (selection.count !== 1) throw new ConflictException('Ancillary payment terms changed');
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

      if (pendingReplay && (preparedAttempt || paymentId !== pendingReplay.paymentId)) return pendingReplay;
      // Only this transaction's own PREPARED dispatch may proceed without a replay lookup.
      if (preparedAttempt && (
        preparedAttempt.kind !== 'DISPATCH' ||
        preparedAttempt.operationId !== operation.id ||
        preparedAttempt.claimFence !== claim.fence ||
        operation.workflowId !== claim.workflowId ||
        operation.paymentId !== paymentId ||
        operation.logicalSequence !== targetAttemptNumber ||
        operation.provider !== 'STRIPE' ||
        operation.purpose !== 'PAYMENT_INTENT_CREATE'
      )) throw new ConflictException('Prepared payment attempt does not match this reservation');

      const [currentPayment, currentOperation, existingAttempts] = preparedAttempt
        ? ([null, null, []] as const)
        : await Promise.all([
            this.prisma.payment.findUnique({
              where: { id: paymentId },
              select: {
                status: true,
                stripePaymentIntentId: true,
                ancillarySelectionId: true,
                ancillarySelectionVersion: true,
              },
            }),
            this.prisma.providerOperation.findUnique({
              where: { id: operation.id },
              select: { status: true },
            }),
            this.prisma.providerAttempt.findMany({
              where: { operationId: operation.id },
              select: { id: true },
              take: 1,
            }),
          ]);
      if (!preparedAttempt && (
        !currentPayment ||
        (currentPayment.ancillarySelectionId ?? null) !== (dto.ancillarySelectionId ?? null) ||
        (currentPayment.ancillarySelectionVersion ?? null) !== (dto.ancillarySelectionVersion ?? null)
      )) throw new ConflictException('Payment reservation terms changed');

      const hasExistingAttempts = existingAttempts.length > 0;

      // Helper for authorization preparation (Finding 4)
      const ensureAuthorizationPrepared = async (): Promise<ProviderOperationRef> => {
        if (!this.providerOperationService) {
          throw new InternalServerErrorException('Provider operation service is unavailable');
        }
        const authRawHash = crypto
          .createHash('sha256')
          .update(`${dto.bookingIntentId}:${paymentId}:auth:${targetAttemptNumber}`)
          .digest('hex');
        return this.providerOperationService.ensureAuthorizationPrepared(claim, {
          logicalSequence: targetAttemptNumber,
          paymentId,
          requestFingerprint: `sha256:${authRawHash.slice(0, 64)}`,
        });
      };

      // Check if existing attempts / unfinished or confirmed operation exists (Finding 1 & 3: Port Replay)
      if (
        pendingReplay ||
        hasExistingAttempts ||
        currentOperation?.status === 'PREPARED' ||
        currentOperation?.status === 'UNRESOLVED' ||
        currentOperation?.status === 'CONFIRMED'
      ) {
        // Unknown/missing intent ID: remains stable pending, no new financial operation
        if (!currentPayment?.stripePaymentIntentId) {
          await safeRelease();
          const pendingResponse: PaymentResponseDto = {
            paymentId,
            clientSecret: '',
            status: 'PENDING',
          };
          await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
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
          await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
          return pendingResponse;
        }

        const isConfirmedReplay = currentOperation?.status === 'CONFIRMED';
        if (isConfirmedReplay) {
          await ensureAuthorizationPrepared();
          await this.providerOperationService.closeUnfinishedReadObservationAttempts(claim, {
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
          reconAttempt = await this.providerOperationService.prepareReadObservationAttempt(claim, {
            operationId: operation.id,
            requestFingerprint,
          });
        } else {
          reconAttempt = await this.providerOperationService.prepareAttempt(claim, {
            operationId: operation.id,
            kind: 'RECONCILIATION',
            requestFingerprint,
          });
        }

        const reconControl: PortInvocationControl = {
          beforeInvoke: async () => {
            triggerRenewal();
            await settleRenewals();
            if (claimLost) {
              throw new ConflictException('Workflow claim lease expired while waiting in dispatch queue');
            }
          },
          idempotencyKey: `${dto.bookingIntentId}:${paymentId}:recon:${knownIntentId}`,
          attemptId: reconAttempt.id,
          operationId: operation.id,
          claimFence: claim.fence,
        };

        let observation: StripeIntentObservation;
        try {
          if (!this.paymentGateway.observePaymentIntent) {
            throw new InternalServerErrorException('Payment gateway observePaymentIntent is unavailable');
          }
          observation = await this.paymentGateway.observePaymentIntent(knownIntentId, reconControl);
        } catch (obsError) {
          await stopRenewalTimer();
          await settleRenewals();
          if (
            claimLost ||
            (obsError instanceof ConflictException && obsError.message.includes('lease expired'))
          ) {
            const pendingLoss = await checkClaimLoss(paymentId);
            if (pendingLoss) return pendingLoss;
          }

          // Error / unavailable: record unresolved outcome, safe release, return stable pending
          if (isConfirmedReplay) {
            await this.providerOperationService.recordReadObservationOutcome(claim, {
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
            await this.providerOperationService.recordOutcome(claim, {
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
          await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
          await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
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
        const obsMatchesBookingIntent = observation.linkage?.observedBookingIntentId === dto.bookingIntentId;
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
        if (observationVerified && needsConfirmation && observation.outcome !== 'UNRESOLVED' && observation.outcome !== 'DEFINITIVE_FAILURE') {
          if (isConfirmedReplay) {
            const recordResult = await this.providerOperationService.recordReadObservationOutcome(claim, {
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
            });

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
            await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
            await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, responseBody);
            return responseBody;
          } else {
            const recordResult = await this.providerOperationService.recordOutcome(claim, {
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
            await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
            await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.CREATED, responseBody);
            return responseBody;
          }
        }

        // Unverified or mismatched facts: record outcome and return stable PENDING
        if (isConfirmedReplay) {
          await this.providerOperationService.recordReadObservationOutcome(claim, {
            attemptId: reconAttempt.id,
            outcome: observation.outcome === 'DEFINITIVE_FAILURE' ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
            eventType: observation.outcome === 'DEFINITIVE_FAILURE' ? 'PAYMENT_INTENT_FAILED' : 'PAYMENT_INTENT_UNRESOLVED',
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
          await this.providerOperationService.recordOutcome(claim, {
            attemptId: reconAttempt.id,
            outcome: observation.outcome === 'DEFINITIVE_FAILURE' ? 'DEFINITIVE_FAILURE' : 'UNRESOLVED',
            eventType: observation.outcome === 'DEFINITIVE_FAILURE' ? 'PAYMENT_INTENT_FAILED' : 'PAYMENT_INTENT_UNRESOLVED',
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
        await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
        await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
        return pendingResponse;
      }

      // 5. Fresh Dispatch: Prepare attempt before provider invocation (outside DB transaction)
      // A prior process may have stopped after reservation but before dispatch.
      // Never attach today's selection to an unbound or stale reservation.
      let attempt = preparedAttempt;
      if (!attempt) {
        const boundIntent = await this.prisma.bookingIntent.findUnique({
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
        ) throw new ConflictException('Payment reservation is not ready for dispatch');
        attempt = await this.providerOperationService.prepareAttempt(claim, {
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
          if (claimLost) {
            throw new ConflictException('Workflow claim lease expired while waiting in dispatch queue');
          }
        },
        idempotencyKey: `${dto.bookingIntentId}:${paymentId}`,
        attemptId: attempt.id,
        operationId: operation.id,
        claimFence: claim.fence,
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
        if (!this.paymentGateway.createPaymentIntent) {
          throw new InternalServerErrorException('Payment gateway createPaymentIntent is unavailable');
        }
        gatewayOutcome = await this.paymentGateway.createPaymentIntent(input, control);
      } catch (dispatchError) {
        await stopRenewalTimer();
        await settleRenewals();
        if (
          claimLost ||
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
            claimFence: claim.fence,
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
      const recordResult = await this.providerOperationService.recordOutcome(claim, {
        evidenceOnly: claimLost,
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

        await this.auditService.createLog(this.prisma, {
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
        await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
        await this.idempotencyService.completeKey(
          idempotencyKey,
          HttpStatus.CREATED,
          responseBody,
        );
        return responseBody;
      }

      await safeRelease();

      const pendingResponse: PaymentResponseDto = {
        paymentId,
        clientSecret: '',
        status: 'PENDING',
      };
      await this.idempotencyService.updateRecoveryPoint(idempotencyKey, 'started');
      await this.idempotencyService.completeKey(idempotencyKey, HttpStatus.OK, pendingResponse);
      return pendingResponse;
    } finally {
      await stopRenewalTimer();
      try {
        await safeRelease();
      } catch {
        // Ignore secondary errors on release
      }
    }
  }

  /**
   * Retrieve payment and booking status
   */
  async getPaymentStatus(paymentId: string, userId: string): Promise<unknown> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { bookingIntent: true },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    if (payment.bookingIntent.userId !== userId) {
      throw new ForbiddenException('You do not own this payment');
    }

    return {
      paymentId: payment.id,
      status: toPublicPaymentStatus(payment.status),
      amount: payment.amount,
      currency: payment.currency,
      bookingIntentStatus: payment.bookingIntent.status,
      attemptNumber: payment.attemptNumber,
    };
  }
}
