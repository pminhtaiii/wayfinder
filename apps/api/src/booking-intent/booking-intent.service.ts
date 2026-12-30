import { randomUUID } from 'crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { FlightOffer, Prisma, PassengerType } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  FLIGHT_SEARCH_PORT,
  type FlightSearchPort,
  type FlightOfferPassenger,
} from '@/supplier/search/flight-search.port';
import { AuditService } from '@/audit/audit.service';
import { EncryptionService } from '@/common/encryption.service';
import { CreateIntentDto } from './dto/create-intent.dto';
import {
  BookingReadinessRequestDto,
  BookingReadinessResponseDto,
} from './dto/booking-readiness.dto';
import { BookingReadinessService } from './booking-readiness.service';
import { ChatHandoffService } from '@/chat-handoff/chat-handoff.service';
import { PassengerSourceResolverService } from './passenger-source-resolver.service';
import { PassengerSnapshotService } from './passenger-snapshot.service';
import type { MaskedPassengerSummary } from './passenger-snapshot.service';
import {
  createChatTelemetryEvent,
  emitChatTelemetry,
  type ChatTelemetryOperation,
} from '@/common/observability/chat-observability';
import {
  BookingReadinessMetricsService,
  BOOKING_READINESS_METRIC_COUNTERS,
} from '@/common/observability/booking-readiness.metrics';
import {
  BookingIntentPrefillResponseDto,
  CreateBookingIntentResponseDto,
  GetBookingIntentResponseDto,
} from './dto/intent-response.dto';
import { BookingReadinessObservability } from './booking-readiness.observability';
import { BookingReadinessOperation } from '@/common/observability/booking-readiness-observability.types';

import { acquireIntentHandoff, type IntentContext } from './intent-handoff';
import { fetchLiveOffer, extractSupplierPassengerIds } from './intent-offer';
import { IntentReadModel } from './intent-read-model';
import { IntentPassengers, assertCanonicalProfileRevisions } from './intent-passengers';

@Injectable()
export class BookingIntentService {
  private readonly logger = new Logger(BookingIntentService.name);
  private readonly flightOfferCache = new Map<string, FlightOffer>();

  private readonly passengers: IntentPassengers;
  private readonly readModel: IntentReadModel;
  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLIGHT_SEARCH_PORT) private readonly flightSearchPort: FlightSearchPort,
    private readonly auditService: AuditService,
    private readonly encryptionService: EncryptionService,
    @Optional() private readonly bookingReadinessService?: BookingReadinessService,
    @Optional() passengerSourceResolver?: PassengerSourceResolverService,
    @Optional() private readonly passengerSnapshotService?: PassengerSnapshotService,
    @Optional() private readonly chatHandoffService?: ChatHandoffService,
    @Optional() private readonly bookingReadinessObservability?: BookingReadinessObservability,
    @Optional() private readonly metricsService?: BookingReadinessMetricsService,
  ) {
    this.readModel = new IntentReadModel(prisma, encryptionService);
    this.passengers = new IntentPassengers(
      prisma,
      (value) => this.decryptProfileField(value),
      passengerSourceResolver,
      passengerSnapshotService,
      bookingReadinessService,
    );
  }

  async getAdvisoryReadiness(
    userId: string,
    dto: BookingReadinessRequestDto,
    context?: { traceId?: string; correlationId?: string },
  ): Promise<BookingReadinessResponseDto> {
    if (!this.bookingReadinessService) {
      throw new ServiceUnavailableException({
        code: 'FEATURE_DISABLED',
        message: 'Booking readiness service is unavailable',
      });
    }

    return this.bookingReadinessService.getAdvisoryReadiness(userId, dto, context);
  }

  async createIntent(
    userId: string,
    dto: CreateIntentDto,
    context?: IntentContext,
  ): Promise<CreateBookingIntentResponseDto> {
    const startedAt = Date.now();
    const claim = await acquireIntentHandoff(
      this.chatHandoffService,
      this.logger,
      userId,
      dto,
      context,
      startedAt,
    );
    const { targetFlightOfferId, handoff } = claim;
    let isSuccess = false;
    try {
      if (!targetFlightOfferId) {
        throw new HttpException(
          {
            code: 'OFFER_NOT_FOUND',
            message: 'Flight offer id or handoff token is required',
          },
          HttpStatus.BAD_REQUEST,
        );
      }

      let flightOffer = handoff?.flightOffer ?? this.flightOfferCache.get(targetFlightOfferId);
      if (!flightOffer) {
        const loadedFlightOffer = await this.prisma.flightOffer.findUnique({
          where: { id: targetFlightOfferId },
        });
        if (loadedFlightOffer) {
          flightOffer = loadedFlightOffer;
          if (this.flightOfferCache.size >= 500) {
            const firstKey = this.flightOfferCache.keys().next().value;
            if (firstKey) this.flightOfferCache.delete(firstKey);
          }
          this.flightOfferCache.set(targetFlightOfferId, loadedFlightOffer);
        }
      }

      if (!flightOffer) {
        throw new HttpException(
          {
            code: 'OFFER_NOT_FOUND',
            message: 'Flight offer not found',
          },
          HttpStatus.NOT_FOUND,
        );
      }

      const { canonicalPassengers, legacyPassengers, passengersForValidation } =
        await this.passengers.resolve(userId, dto, flightOffer, context?.allowLegacy !== false);
      if (claim.lost) {
        throw new ConflictException({ code: 'CLAIM_LOST', message: 'Handoff claim was lost' });
      }

      const liveOfferPromise = this.fetchLiveOffer(flightOffer.supplierOfferId, 25000);
      const readinessPromise = canonicalPassengers
        ? this.bookingReadinessService!.evaluateAuthoritativeReadiness(
            flightOffer.rawOffer,
            canonicalPassengers,
            {
              traceId: context?.traceId,
              correlationId: context?.correlationId,
            },
            flightOffer,
          )
        : Promise.resolve(null);

      const [liveOffer, authoritativeReadiness] = await Promise.all([
        liveOfferPromise,
        readinessPromise,
      ]);

      if (authoritativeReadiness && !authoritativeReadiness.ready) {
        this.metricsService?.increment(
          BOOKING_READINESS_METRIC_COUNTERS.BOOKING_INTENT_AUTHORITATIVE_REJECTIONS,
        );
        throw new HttpException(
          {
            code: 'BOOKING_NOT_READY',
            message: 'Booking is not ready',
            ...authoritativeReadiness,
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }

      const confirmedPrice = Number(liveOffer.totalAmount);
      const originalPrice = Number(flightOffer.price);
      const now = new Date();
      const parsedTtl = Number(process.env.BOOKING_INTENT_TTL_MINUTES);
      const ttlMinutes =
        isNaN(parsedTtl) || !process.env.BOOKING_INTENT_TTL_MINUTES ? 30 : parsedTtl;
      const intentExpiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);

      const supplierPassengerIds = this.extractSupplierPassengerIds(
        liveOffer.passengers,
        passengersForValidation,
      );

      const canonicalSnapshotPassengers = canonicalPassengers?.map((passenger, index) => ({
        ...passenger,
        supplierPassengerId: supplierPassengerIds[index],
        position: index,
      }));

      const readinessScope = authoritativeReadiness
        ? authoritativeReadiness.scope === 'INTERNATIONAL'
          ? 'INTERNATIONAL'
          : 'DOMESTIC'
        : 'DOMESTIC';

      let maskedPassengers: MaskedPassengerSummary[] | null = null;
      const intentId = randomUUID();
      const snapshotData = canonicalSnapshotPassengers
        ? this.passengerSnapshotService!.buildSnapshotData({
            intentId,
            passengers: canonicalSnapshotPassengers,
            scope: readinessScope,
          })
        : null;
      maskedPassengers = snapshotData?.maskedPassengers ?? null;

      const created = await this.prisma.$transaction(
        async (tx) => {
          if (canonicalPassengers && canonicalPassengers.some((p) => p.travelerProfileId)) {
            await assertCanonicalProfileRevisions(tx, userId, canonicalPassengers);
          }

          const intent = await tx.bookingIntent.create({
            data: {
              id: intentId,
              userId,
              flightOfferId: flightOffer.id,
              supplierOfferId: flightOffer.supplierOfferId,
              originalPrice: flightOffer.price,
              confirmedPrice: new Prisma.Decimal(confirmedPrice),
              currency: liveOffer.currency,
              priceChanged: originalPrice !== confirmedPrice,
              pricedAt: now,
              origin: flightOffer.origin,
              destination: flightOffer.destination,
              departureDate: flightOffer.departureDate,
              returnDate: flightOffer.returnDate,
              cabinClass: flightOffer.cabinClass,
              adults: flightOffer.adults,
              children: flightOffer.children,
              infants: flightOffer.infants,
              rawOfferSnapshot: this.toInputJsonValue(liveOffer.raw),
              intentExpiresAt,
              offerExpiresAt: liveOffer.offerExpiresAt,
            },
          });

          const createPassengersPromise = snapshotData
            ? (async () => {
                if (tx.bookingIntentPassenger.createMany) {
                  await tx.bookingIntentPassenger.createMany({
                    data: snapshotData.persistenceInput,
                  });
                  return snapshotData.persistenceInput.map((input, index) => ({
                    id: `p_${intent.id}_${index}`,
                    ...input,
                  }));
                }
                return Promise.all(
                  snapshotData.persistenceInput.map((data) =>
                    tx.bookingIntentPassenger.create({ data }),
                  ),
                );
              })()
            : Promise.all(
                (legacyPassengers ?? []).map((passenger, index) =>
                  tx.bookingIntentPassenger.create({
                    data: {
                      intentId: intent.id,
                      position: index,
                      type: passenger.type,
                      givenName: passenger.givenName,
                      familyName: passenger.familyName,
                      dateOfBirth: this.asDate(passenger.dateOfBirth),
                      gender: passenger.gender.toLowerCase(),
                      nationality: passenger.nationality
                        ? passenger.nationality.toUpperCase()
                        : null,
                      passportNumber: passenger.passportNumber
                        ? this.encryptionService.encrypt(passenger.passportNumber)
                        : null,
                      passportExpiry: passenger.passportExpiry
                        ? this.encryptionService.encrypt(passenger.passportExpiry)
                        : null,
                      travelerProfileId: passenger.travelerProfileId || null,
                      supplierPassengerId: supplierPassengerIds[index],
                    },
                  }),
                ),
              );

          const updateHandoffPromise = claim.consume(tx, intent.id);

          const [passengers] = await Promise.all([createPassengersPromise, updateHandoffPromise]);

          const telemetryOperation: ChatTelemetryOperation = handoff
            ? 'handoff_consume'
            : 'intent_create';
          const telemetryEvent = createChatTelemetryEvent(
            telemetryOperation,
            'created',
            Date.now() - startedAt,
            {
              traceId: context?.traceId,
              correlationId: context?.correlationId,
            },
            {
              outcome: handoff ? 'consumed' : 'created',
              price_changed: originalPrice !== confirmedPrice,
            },
          );
          if (this.auditService) {
            await this.auditService.createLog(tx, {
              userId,
              action: handoff ? 'chat_handoff_consumed' : 'booking_intent_created',
              resourceType: handoff ? 'ChatHandoff' : 'BookingIntent',
              resourceId: handoff ? null : intent.id,
              ipAddress: context?.ipAddress,
              traceId: telemetryEvent.trace_id,
              correlationId: telemetryEvent.correlation_id,
              metadata: {
                operation: telemetryEvent.operation,
                metric: telemetryEvent.metric,
                status: telemetryEvent.status,
                latency_ms: telemetryEvent.latency_ms,
                ...telemetryEvent.metadata,
              },
            });
          }

          return { intent, passengers, maskedPassengers, telemetryEvent };
        },
        {
          maxWait: 10000,
          timeout: 15000,
        },
      );

      try {
        emitChatTelemetry(this.logger, created.telemetryEvent);
      } catch {
        try {
          this.logger.warn('Chat telemetry emission failed');
        } catch (_) {
          // Swallow error to prevent crash if logger sink throws
        }
      }

      if (this.bookingReadinessObservability) {
        try {
          this.bookingReadinessObservability.recordOutcome({
            operation: BookingReadinessOperation.INTENT_CREATE,
            status: 'created',
            latencyMs: Date.now() - startedAt,
            metadata: {
              scope: readinessScope,
              passengerCount: (canonicalPassengers ?? legacyPassengers ?? []).length,
              status: 'created',
            },
            context: {
              traceId: context?.traceId,
              correlationId: context?.correlationId,
            },
          });
        } catch {
          try {
            this.logger.warn('Booking readiness observability emission failed');
          } catch (_) {
            // Swallow error to prevent crash if logger sink throws
          }
        }
      }

      isSuccess = true;
      this.metricsService?.increment(BOOKING_READINESS_METRIC_COUNTERS.BOOKING_INTENT_CREATIONS);
      return {
        intentId: created.intent.id,
        status: created.intent.status,
        originalPrice,
        confirmedPrice,
        priceChanged: created.intent.priceChanged,
        currency: created.intent.currency,
        pricedAt: created.intent.pricedAt.toISOString(),
        intentExpiresAt: created.intent.intentExpiresAt.toISOString(),
        offerExpiresAt: created.intent.offerExpiresAt
          ? created.intent.offerExpiresAt.toISOString()
          : null,
        passengers: (
          created.maskedPassengers ??
          created.passengers
            .sort((a, b) => a.position - b.position)
            .map((passenger, index) => this.readModel.toSafePassengerSummary(passenger, index))
        ).map((passenger, index) => ({
          ...passenger,
          id: created.passengers[index]?.id ?? `${created.intent.id}-${passenger.passengerOrdinal}`,
          passportNumber: null,
          passportExpiry: null,
        })),
        flight: {
          origin: created.intent.origin,
          destination: created.intent.destination,
          departureDate: this.toDateOnly(created.intent.departureDate),
          returnDate: created.intent.returnDate ? this.toDateOnly(created.intent.returnDate) : null,
          cabinClass: created.intent.cabinClass,
        },
      };
    } finally {
      await claim.release(isSuccess);
    }
  }

  async getIntent(userId: string, intentId: string): Promise<GetBookingIntentResponseDto> {
    return this.readModel.getIntent(userId, intentId);
  }
  async getPrefill(userId: string): Promise<BookingIntentPrefillResponseDto> {
    return this.readModel.getPrefill(userId);
  }
  private decryptProfileField(value: string | null) {
    return this.readModel.decryptProfileField(value);
  }
  private fetchLiveOffer(duffelOfferId: string, timeoutMs?: number) {
    return fetchLiveOffer(this.flightSearchPort, duffelOfferId, timeoutMs);
  }
  private extractSupplierPassengerIds(
    supplierPassengers: readonly FlightOfferPassenger[],
    passengers: readonly { type: PassengerType }[],
  ): string[] {
    return extractSupplierPassengerIds(supplierPassengers, passengers);
  }
  async expireExpiredIntents(now: Date = new Date()): Promise<{ expiredCount: number }> {
    const updateResult = await this.prisma.$transaction(async (tx) => {
      const result = await tx.bookingIntent.updateMany({
        where: {
          status: 'PENDING',
          intentExpiresAt: {
            lt: now,
          },
        },
        data: {
          status: 'EXPIRED',
        },
      });

      if (result.count > 0) {
        await this.auditService.createLog(tx, {
          userId: null,
          action: 'booking_intent_expired',
          resourceType: 'BookingIntent',
          resourceId: null,
          metadata: {
            count: result.count,
          },
        });
      }

      return result;
    });

    return { expiredCount: updateResult.count };
  }

  async deleteExpiredIntents(now: Date = new Date()): Promise<{ deletedCount: number }> {
    const rawGrace = process.env.BOOKING_INTENT_GRACE_HOURS;
    let graceHours = 24;
    if (rawGrace !== undefined && rawGrace !== null && rawGrace !== '') {
      const parsedGrace = Number(rawGrace);
      if (Number.isFinite(parsedGrace) && parsedGrace > 0) {
        graceHours = parsedGrace;
      }
    }
    const cutoff = new Date(now.getTime() - graceHours * 60 * 60 * 1000);

    const deleteResult = await this.prisma.$transaction(async (tx) => {
      const result = await tx.bookingIntent.deleteMany({
        where: {
          status: 'EXPIRED',
          updatedAt: {
            lt: cutoff,
          },
        },
      });

      if (result.count > 0) {
        await this.auditService.createLog(tx, {
          userId: null,
          action: 'booking_intent_deleted',
          resourceType: 'BookingIntent',
          resourceId: null,
          metadata: {
            count: result.count,
          },
        });
      }

      return result;
    });

    return { deletedCount: deleteResult.count };
  }

  private asDate(input: string): Date {
    return new Date(`${input}T00:00:00.000Z`);
  }

  private toDateOnly(input: Date): string {
    return input.toISOString().slice(0, 10);
  }

  private toInputJsonValue(value: unknown): Prisma.InputJsonValue {
    // Prisma InputJsonValue requires JSON-serializable values, so we normalize unknown data.
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
  }
}
