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
import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';
import { CreatePaymentDto } from '@/payment/dto/create-payment.dto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { Prisma, PaymentStatus } from '@prisma/client';
import { toPublicPaymentStatus } from '@shared/types/payment.types';
import { AncillaryPaymentValidationService } from '@/payment/ancillary-payment-validation.service';
import { ProviderOperationService } from '@/payment-fulfillment/provider-operation.service';
import { FulfillmentWorkflowRepository } from '@/payment-fulfillment/fulfillment-workflow.repository';
import { PAYMENT_GATEWAY_PORT, type PaymentGatewayPort } from '@/payment-fulfillment/ports';
import type { ValidatedAncillaryPayment } from '@/payment/ancillary-payment-validation.service';
import { majorUnitsToMinor } from './payment-terms';
import {
  reserveLegacyPayment,
  readPaymentReservation,
  type PaymentReservation,
} from './legacy-payment-reservation';
import { dispatchLegacyPayment } from './legacy-payment-dispatch';
import { runClaimedPayment } from './claimed-payment';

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
      const replay: PaymentResponseDto =
        typeof existingKey.responseBody === 'string'
          ? JSON.parse(existingKey.responseBody)
          : (existingKey.responseBody as unknown as PaymentResponseDto);
      if (replay.status !== 'PENDING' || !replay.paymentId) return replay;
      // A pending receipt can outlive the reservation. Only resume the same
      // enrolled payment after creation, never dispatch a fresh attempt.
      const payment = await this.prisma.payment.findUnique({
        where: { id: replay.paymentId },
        select: { bookingIntentId: true, fulfillmentWorkflowId: true, status: true },
      });
      if (
        !payment?.fulfillmentWorkflowId ||
        payment.bookingIntentId !== dto.bookingIntentId ||
        payment.status !== PaymentStatus.CREATED
      )
        return replay;
      pendingReplay = replay;
    }

    if (preflightIntent.status !== 'PENDING' && preflightIntent.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException('Booking intent is not in an allowed status for payment');
    }

    const preflightNow = new Date();
    if (
      preflightIntent.intentExpiresAt &&
      new Date(preflightIntent.intentExpiresAt) <= preflightNow
    ) {
      throw new GoneException('Booking intent has expired');
    }
    if (
      preflightIntent.offerExpiresAt &&
      new Date(preflightIntent.offerExpiresAt) <= preflightNow
    ) {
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
      Boolean(
        await this.prisma.fulfillmentWorkflow?.findUnique({
          where: { bookingIntentId: dto.bookingIntentId },
          select: { id: true },
        }),
      );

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
      }

      const result = await reserveLegacyPayment(this.prisma, {
        dto,
        idempotencyKey,
        userId,
        requestHash,
        requestPath,
        lockedAt: idempotency.lockedAt,
        recoveredReservation,
        reuseAttemptNumber,
        validatedAncillary,
        validated,
      });
      return await dispatchLegacyPayment(
        {
          prisma: this.prisma,
          stripeService: this.stripeService,
          idempotencyService: this.idempotencyService,
          auditService: this.auditService,
          logger: this.logger,
        },
        { dto, idempotencyKey, userId, ipAddress, result, validatedAncillary, boundPaymentReplay },
      );
    } catch (error) {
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
        throw new BadRequestException(
          'Ancillary selection ID and version must be provided together',
        );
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
        )
          throw new ConflictException('Payment reservation terms changed');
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

    return runClaimedPayment(
      {
        dto,
        idempotencyKey,
        userId,
        ipAddress,
        intent,
        validatedAncillary,
        boundAmount,
        pendingReplay,
        prisma: this.prisma,
        stripeService: this.stripeService,
        auditService: this.auditService,
        idempotencyService: this.idempotencyService,
        paymentGateway: this.paymentGateway,
        providerOperationService: this.providerOperationService,
        workflowRepository: this.workflowRepository,
      },
      acquiredClaim,
    );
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
