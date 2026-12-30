import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { hasStripePaymentIntentId } from './stripe-payment-intent-reference';
import { EnrolledConfirmation } from './confirmation/enrolled';
import { reconcileRejection } from './confirmation/reconcile-rejection';
import type { Payment } from '@prisma/client';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from './fulfillment-workflow.repository';
import { ProviderOperationService } from './provider-operation.service';
import {
  PaymentIdempotencyService,
  SagaOwnership,
} from '@/idempotency/payment-idempotency.service';
import { PaymentMethodService } from '@/payment/payment-method.service';
import { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import { BookingPassengerFinalValidatorService } from '@/booking-intent/booking-passenger-final-validator.service';
import { AuditService } from '@/audit/audit.service';
import { BookingEventPublisherService } from '@/domain-events';
import { ConfirmPaymentDto } from '@/payment/dto/confirm-payment.dto';
import { FLIGHT_SEARCH_PORT } from '@/supplier/search/flight-search.port';
import type { FlightSearchPort } from '@/supplier/search/flight-search.port';
import {
  PAYMENT_GATEWAY_PORT,
  FULFILLMENT_GATEWAY_PORT,
  PaymentGatewayPort,
  FulfillmentGatewayPort,
  PortInvocationControl,
} from './ports';

import { authorizePayment } from './confirmation/authorization';
import { createSupplierOrder } from './confirmation/supplier';
import { capturePayment } from './confirmation/capture';
import { restoreCompleted, completeCaptured } from './confirmation/completion';
import { recoverBackground } from './confirmation/recovery';
import type { ConfirmationServices, BookingConfirmation } from './confirmation/types';

@Injectable()
export class PaymentFulfillmentSaga {
  private readonly logger = new Logger(PaymentFulfillmentSaga.name);
  public timeoutMs = 25000;

  constructor(
    @Inject(PAYMENT_GATEWAY_PORT)
    private readonly paymentGateway: PaymentGatewayPort,
    @Inject(FULFILLMENT_GATEWAY_PORT)
    private readonly fulfillmentGateway: FulfillmentGatewayPort,
    private readonly idempotency: PaymentIdempotencyService,
    private readonly paymentMethodService: PaymentMethodService,
    private readonly bookingLifecycleService: BookingLifecycleService,
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Inject(FLIGHT_SEARCH_PORT)
    private readonly flightSearchPort: FlightSearchPort,
    @Optional()
    private readonly bookingPassengerFinalValidator?: BookingPassengerFinalValidatorService,
    @Optional()
    private readonly publisher?: BookingEventPublisherService,
    @Optional() private readonly workflows?: FulfillmentWorkflowRepository,
    @Optional() private readonly operations?: ProviderOperationService,
  ) {}

  private get services(): ConfirmationServices {
    return {
      logger: this.logger,
      idempotency: this.idempotency,
      paymentGateway: this.paymentGateway,
      fulfillmentGateway: this.fulfillmentGateway,
      bookingLifecycleService: this.bookingLifecycleService,
      prisma: this.prisma,
      auditService: this.auditService,
      publisher: this.publisher,
    };
  }

  async reconcileRejection(
    claim: WorkflowClaim,
    payment: Payment,
    bookingId: string,
    actorId: string | null,
  ): Promise<boolean> {
    if (!this.workflows || !this.operations) throw new ConflictException('Workflow unavailable');
    return reconcileRejection({
      claim,
      payment,
      bookingId,
      actorId,
      services: this.services,
      workflows: this.workflows,
      journal: this.operations,
    });
  }

  async confirmPayment(
    dto: ConfirmPaymentDto,
    idempotencyKey: string,
    userId: string,
    traceContext?: { traceId?: string; correlationId?: string },
  ): Promise<unknown> {
    const requestHash = this.idempotency.computeHash(dto);
    const idempotency = await this.idempotency.acquireOrReplay(
      idempotencyKey,
      requestHash,
      userId,
      '/api/bookings/payment/confirm',
    );

    if (idempotency.status === 'replay') {
      try {
        return JSON.parse(idempotency.responseBody);
      } catch {
        return idempotency.responseBody;
      }
    }

    const ownership: SagaOwnership = {
      key: idempotencyKey,
      userId,
      requestPath: '/api/bookings/payment/confirm',
      requestHash,
      lockedAt: idempotency.lockedAt,
    };

    let isFinished = false;
    const confirmPromise = (async () => {
      try {
        const result = await this.executeConfirmPayment(
          dto,
          idempotencyKey,
          userId,
          ownership,
          traceContext,
        );
        isFinished = true;
        return result;
      } catch (error) {
        isFinished = true;
        throw error;
      }
    })();

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<{ isTimeout: true }>((resolve) => {
      timer = setTimeout(() => resolve({ isTimeout: true }), this.timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });

    try {
      const raceResult = await Promise.race([confirmPromise, timeoutPromise]);

      if (
        raceResult &&
        typeof raceResult === 'object' &&
        'isTimeout' in raceResult &&
        raceResult.isTimeout &&
        !isFinished
      ) {
        this.logger.log('[confirmPayment] Hit Tier 2 timeout (25s). Handoff to async polling.');

        confirmPromise.catch((err: unknown) => {
          this.logger.error(
            `[confirmPayment] Background execution failed for payment ${dto.paymentId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
            err instanceof Error ? err.stack : undefined,
          );
          this.handleBackgroundError(dto.paymentId, idempotencyKey, userId, ownership, err).catch(
            (bgErr: unknown) => {
              this.logger.error(
                `[confirmPayment] Failed to execute background error recovery: ${
                  bgErr instanceof Error ? bgErr.message : String(bgErr)
                }`,
                bgErr instanceof Error ? bgErr.stack : undefined,
              );
            },
          );
        });

        return {
          status: 'PENDING',
          message: 'Booking is being confirmed. Please poll status.',
          pollUrl: `/api/bookings/payment/${dto.paymentId}/status`,
        };
      }

      if (timer) {
        clearTimeout(timer);
      }
      return raceResult;
    } catch (error) {
      if (timer) {
        clearTimeout(timer);
      }
      throw error;
    }
  }

  async executeConfirmPayment(
    dto: ConfirmPaymentDto,
    idempotencyKey: string,
    userId: string,
    ownership?: SagaOwnership,
    traceContext?: { traceId?: string; correlationId?: string },
  ): Promise<unknown> {
    if (!ownership) {
      const requestHash = this.idempotency.computeHash(dto);
      const idempotency = await this.idempotency.acquireOrReplay(
        idempotencyKey,
        requestHash,
        userId,
        '/api/bookings/payment/confirm',
      );

      if (idempotency.status === 'replay') {
        try {
          return JSON.parse(idempotency.responseBody);
        } catch {
          return idempotency.responseBody;
        }
      }

      ownership = {
        key: idempotencyKey,
        userId,
        requestPath: '/api/bookings/payment/confirm',
        requestHash,
        lockedAt: idempotency.lockedAt,
      };
    }

    const currentOwnership = ownership;
    let claim: WorkflowClaim | null = null;
    const control: PortInvocationControl = {
      beforeInvoke: () => this.idempotency.assertOwned(currentOwnership),
    };

    try {
      const payment = await this.prisma.payment.findUnique({
        where: { id: dto.paymentId },
        include: {
          bookingIntent: true,
          ancillarySelection: {
            include: {
              seatSelections: true,
              baggageSelections: {
                include: {
                  segments: true,
                },
              },
            },
          },
        },
      });

      if (!payment) {
        throw new NotFoundException('Payment record not found');
      }

      if (payment.bookingIntent.userId !== userId) {
        throw new ForbiddenException('You do not own this payment');
      }
      if (payment.status === 'RESERVED' || !hasStripePaymentIntentId(payment)) {
        throw new ConflictException('Payment is awaiting provider confirmation');
      }

      if (dto.bookingId && typeof this.prisma.booking?.findUnique === 'function') {
        const requestedBooking = await this.prisma.booking.findUnique({
          where: { id: dto.bookingId },
        });
        if (requestedBooking && requestedBooking.userId !== userId) {
          throw new ForbiddenException('You do not own this booking');
        }
      }

      const flightSnapshot = this.flightSearchPort.normalizeStoredFlightSnapshot(
        payment.bookingIntent.rawOfferSnapshot,
      );
      const canonicalBooking = await this.bookingLifecycleService.createBooking(
        userId,
        dto.bookingId,
        payment.bookingIntentId,
        payment.id,
        undefined,
        flightSnapshot ?? undefined,
      );

      if (canonicalBooking.userId !== userId) {
        throw new ForbiddenException('You do not own this booking');
      }

      let recoveryPoint = await this.idempotency.getResumePoint(idempotencyKey);
      if (!recoveryPoint) {
        recoveryPoint = 'started';
      }

      const services = this.services;
      const request: BookingConfirmation = {
        payment,
        userId,
        ownership: currentOwnership,
        control,
        bookingId: canonicalBooking.id,
      };
      if (payment.fulfillmentWorkflowId) {
        if (!this.workflows || !this.operations)
          throw new ConflictException('Workflow unavailable');
        if (payment.status === 'SUCCEEDED' && payment.bookingIntent.status === 'CONFIRMED') {
          return await restoreCompleted(services, request);
        }
        claim = await this.workflows.acquireClaim(payment.bookingIntentId, {
          kind: 'SAGA',
          actorId: userId,
        });
        if (!claim || claim.workflowId !== payment.fulfillmentWorkflowId) {
          return { status: 'PENDING', paymentId: payment.id };
        }
        const enrolled = new EnrolledConfirmation(
          services,
          this.workflows,
          this.operations,
          claim,
          request,
        );
        request.enrolled = enrolled;
        control.beforeInvoke = async () => {
          await services.idempotency.assertOwned(currentOwnership);
          await enrolled.checkpoint();
        };
        await enrolled.checkpoint();
        const existing = await this.prisma.providerOperation.findMany({
          where: {
            workflowId: claim.workflowId,
            paymentId: payment.id,
            purpose: { in: ['ORDER_CREATE', 'CAPTURE'] },
          },
        });
        const capture = existing.find((entry) => entry.purpose === 'CAPTURE');
        const order = existing.find((entry) => entry.purpose === 'ORDER_CREATE');
        if (capture && capture.status !== 'NOT_STARTED') {
          if (capture.status !== 'CONFIRMED' || order?.status !== 'CONFIRMED') {
            return { status: 'PENDING', paymentId: payment.id };
          }
          recoveryPoint = 'captured';
        } else if (order && order.status !== 'NOT_STARTED') {
          if (order.status !== 'CONFIRMED') return { status: 'PENDING', paymentId: payment.id };
          recoveryPoint = 'duffel_order_created';
        } else {
          await enrolled.requireAuthorization();
          recoveryPoint = 'started';
        }
      }
      if (recoveryPoint === 'completed') return await restoreCompleted(services, request);
      if (recoveryPoint === 'started') {
        request.payment = await authorizePayment(services, request);
        recoveryPoint = 'stripe_authorized';
      }
      if (recoveryPoint === 'stripe_authorized') {
        await createSupplierOrder(
          services,
          request,
          this.bookingPassengerFinalValidator,
          traceContext,
        );
        recoveryPoint = 'duffel_order_created';
      }
      if (recoveryPoint === 'duffel_order_created') {
        if (request.enrolled) {
          await request.enrolled.capture();
          await services.idempotency.advanceSagaCheckpoint(currentOwnership, 'captured');
        } else {
          const result = await capturePayment(services, request);
          if (result.kind === 'succeeded') return result.response;
        }
        recoveryPoint = 'captured';
      }
      if (recoveryPoint === 'captured') {
        await request.enrolled?.checkpoint();
        return await completeCaptured(services, request, this.paymentMethodService);
      }
    } catch (error) {
      this.logger.error(
        `[executeConfirmPayment] Error in executeConfirmPayment: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    } finally {
      if (claim) await this.workflows?.releaseClaim(claim);
    }
  }

  async handleBackgroundError(
    paymentId: string,
    idempotencyKey: string,
    userId: string,
    ownership: SagaOwnership,
    error: unknown,
  ): Promise<void> {
    return recoverBackground(this.services, paymentId, idempotencyKey, userId, ownership, error);
  }
}
