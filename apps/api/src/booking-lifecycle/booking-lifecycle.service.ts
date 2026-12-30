import { completionTime } from '@/booking-management/airport-time';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  Booking,
  BookingFailureReason,
  BookingStatus,
  DisruptionActorType,
  DisruptionStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { FlightSnapshot, PassengerSnapshot } from '@shared/booking-types';
import {
  BookingCreatedEvent,
  BookingConfirmedEvent,
  BookingFailedEvent,
  BookingCompletedEvent,
  BookingRecoveryResolvedEvent,
  BookingCancellationPendingEvent,
  BookingCancelledEvent,
  BookingRefundUpdatedEvent,
  BookingEventPublisherService,
  PublishableEvent,
  TransactionEventContext,
} from '@/domain-events';
import { BookingPipelineOutcome, BookingWithRelations } from './booking-lifecycle.types';

type CapturedPayment = { paymentId: string; bookingIntentId: string; userId: string };

function isTransactionEventContext(
  value: Prisma.TransactionClient | TransactionEventContext | undefined,
): value is TransactionEventContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    'tx' in value &&
    'events' in value &&
    Array.isArray(value.events)
  );
}

function resolveTxAndContext(
  txOrContext?: Prisma.TransactionClient | TransactionEventContext,
  context?: TransactionEventContext,
): { tx?: Prisma.TransactionClient; context?: TransactionEventContext } {
  if (isTransactionEventContext(txOrContext)) {
    return {
      tx: txOrContext.tx,
      context: txOrContext,
    };
  }
  if (context) {
    return {
      tx: context.tx,
      context,
    };
  }
  return {
    tx: txOrContext,
    context: undefined,
  };
}

function isSnapshotRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOptionalStringField(record: Record<string, unknown>, field: string): boolean {
  return record[field] === undefined || typeof record[field] === 'string';
}

function hasOptionalOrderField(record: Record<string, unknown>, field: string): boolean {
  const value = record[field];
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function isSnapshotAirport(value: unknown): boolean {
  if (!isSnapshotRecord(value)) return false;
  return (
    typeof value.iataCode === 'string' &&
    typeof value.name === 'string' &&
    typeof value.city === 'string' &&
    hasOptionalStringField(value, 'terminal') &&
    hasOptionalStringField(value, 'gate')
  );
}

function isSnapshotSegment(value: unknown): boolean {
  if (!isSnapshotRecord(value) || !isSnapshotRecord(value.airline)) return false;
  return (
    typeof value.flightNumber === 'string' &&
    typeof value.departureAt === 'string' &&
    typeof value.arrivalAt === 'string' &&
    typeof value.duration === 'string' &&
    typeof value.airline.name === 'string' &&
    typeof value.airline.iataCode === 'string' &&
    hasOptionalStringField(value.airline, 'logoUrl') &&
    isSnapshotAirport(value.departureAirport) &&
    isSnapshotAirport(value.arrivalAirport) &&
    hasOptionalStringField(value, 'aircraftType') &&
    hasOptionalStringField(value, 'supplierSegmentId') &&
    hasOptionalOrderField(value, 'sliceOrder') &&
    hasOptionalOrderField(value, 'segmentOrder') &&
    hasOptionalOrderField(value, 'globalOrder')
  );
}

function isNeutralFlightSnapshot(value: unknown): value is FlightSnapshot {
  if (!isSnapshotRecord(value) || !Array.isArray(value.segments) || value.segments.length === 0) {
    return false;
  }
  return (
    typeof value.totalDuration === 'string' &&
    typeof value.cabinClass === 'string' &&
    typeof value.stops === 'number' &&
    Number.isInteger(value.stops) &&
    value.stops >= 0 &&
    hasOptionalStringField(value, 'baggageAllowance') &&
    hasOptionalStringField(value, 'fareClass') &&
    value.segments.every(isSnapshotSegment)
  );
}

export const ALLOWED_REFUND_SOURCE_STATUSES: Partial<Record<BookingStatus, readonly BookingStatus[]>> = {
  [BookingStatus.CANCELLED_AND_REFUNDED]: [
    BookingStatus.CANCELLED_PENDING_REFUND,
    BookingStatus.REFUND_FAILED_NEEDS_ATTENTION,
    BookingStatus.CANCELLATION_PENDING,
  ],
  [BookingStatus.CANCELLED_NO_REFUND]: [
    BookingStatus.CANCELLATION_PENDING,
    BookingStatus.CANCELLED_PENDING_REFUND,
    BookingStatus.REFUND_FAILED_NEEDS_ATTENTION,
  ],
  [BookingStatus.CANCELLED_PENDING_REFUND]: [
    BookingStatus.REFUND_FAILED_NEEDS_ATTENTION,
    BookingStatus.CANCELLATION_PENDING,
    BookingStatus.CANCELLED_PENDING_REFUND,
  ],
  [BookingStatus.REFUND_FAILED_NEEDS_ATTENTION]: [
    BookingStatus.CANCELLED_PENDING_REFUND,
    BookingStatus.CANCELLATION_PENDING,
    BookingStatus.REFUND_FAILED_NEEDS_ATTENTION,
  ],
};

@Injectable()
export class BookingLifecycleService {
  private readonly logger = new Logger(BookingLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: BookingEventPublisherService,
  ) {}

  private async executeMutation<T>(
    resolvedContext: TransactionEventContext | undefined,
    resolvedTx: Prisma.TransactionClient | undefined,
    operation: (client: Prisma.TransactionClient, events: PublishableEvent[]) => Promise<T>,
  ): Promise<T> {
    if (resolvedContext) {
      return operation(resolvedContext.tx, resolvedContext.events);
    }

    if (resolvedTx) {
      const localEvents: PublishableEvent[] = [];
      return operation(resolvedTx, localEvents);
    }

    const localEvents: PublishableEvent[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      return operation(tx, localEvents);
    });

    if (localEvents.length > 0) {
      await this.publisher.publish(localEvents);
    }

    return result;
  }

  async createBooking(
    userId: string,
    bookingId: string,
    bookingIntentId: string,
    paymentId?: string,
    context?: TransactionEventContext,
    flightSnapshot?: FlightSnapshot,
  ): Promise<Booking> {
    const client = context ? context.tx : this.prisma;

    const intent = await client.bookingIntent.findUnique({
      where: { id: bookingIntentId },
    });
    if (!intent) {
      throw new NotFoundException('Booking intent not found');
    }
    if (intent.userId !== userId) {
      throw new ForbiddenException('You do not own this booking intent');
    }

    const existingByIntent = await client.booking.findUnique({
      where: { bookingIntentId },
    });
    if (existingByIntent) {
      if (existingByIntent.userId !== userId) {
        throw new ForbiddenException('You do not own this booking');
      }
      if (existingByIntent.id !== bookingId) {
        const existingById = await client.booking.findUnique({
          where: { id: bookingId },
        });
        if (existingById && existingById.bookingIntentId !== bookingIntentId) {
          throw new BadRequestException(
            'Booking ID is already associated with a different booking intent',
          );
        }
      }
      if (!existingByIntent.paymentId && paymentId) {
        return await client.booking.update({
          where: { id: existingByIntent.id },
          data: { paymentId },
        });
      }
      return existingByIntent;
    }

    const existingById = await client.booking.findUnique({
      where: { id: bookingId },
    });
    if (existingById) {
      if (existingById.userId !== userId) {
        throw new ForbiddenException('You do not own this booking');
      }
      if (existingById.bookingIntentId !== bookingIntentId) {
        throw new BadRequestException(
          'Booking ID is already associated with a different booking intent',
        );
      }
      if (!existingById.paymentId && paymentId) {
        return await client.booking.update({
          where: { id: existingById.id },
          data: { paymentId },
        });
      }
      return existingById;
    }

    const snapshotToStore =
      flightSnapshot ??
      (isNeutralFlightSnapshot(intent.rawOfferSnapshot)
        ? intent.rawOfferSnapshot
        : undefined);

    let created: Booking;
    try {
      created = await client.booking.create({
        data: {
          id: bookingId,
          userId,
          bookingIntentId,
          totalAmount: intent.confirmedPrice.toString(),
          currency: intent.currency,
          status: BookingStatus.PROCESSING,
          paymentId: paymentId || null,
          ...(snapshotToStore
            ? { flightSnapshot: snapshotToStore as unknown as Prisma.InputJsonValue }
            : {}),
          version: 1,
        },
      });
    } catch (e: unknown) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const fallbackById = await this.prisma.booking.findUnique({
          where: { id: bookingId },
        });
        if (fallbackById) {
          if (fallbackById.userId !== userId) {
            throw new ForbiddenException('You do not own this booking');
          }
          if (fallbackById.bookingIntentId !== bookingIntentId) {
            throw new BadRequestException(
              'Booking ID is already associated with a different booking intent',
            );
          }
          if (!fallbackById.paymentId && paymentId) {
            return await this.prisma.booking.update({
              where: { id: fallbackById.id },
              data: { paymentId },
            });
          }
          return fallbackById;
        }

        const fallbackByIntent = await this.prisma.booking.findUnique({
          where: { bookingIntentId },
        });
        if (fallbackByIntent) {
          if (fallbackByIntent.userId !== userId) {
            throw new ForbiddenException('You do not own this booking');
          }
          if (!fallbackByIntent.paymentId && paymentId) {
            return await this.prisma.booking.update({
              where: { id: fallbackByIntent.id },
              data: { paymentId },
            });
          }
          return fallbackByIntent;
        }
      }
      throw e;
    }

    const createdEvent = new BookingCreatedEvent({
      bookingId: created.id,
      eventId: randomUUID(),
      sourceVersion: created.version ?? 1,
      status: created.status,
      timestamp: new Date(),
    });

    if (context) {
      context.events.push(createdEvent);
    } else {
      await this.publisher.publish([createdEvent]);
    }

    return created;
  }

  async updateToConfirmed(
    bookingId: string,
    pnrReference: string,
    supplierOrderId: string,
    flightSnapshot: FlightSnapshot,
    passengerSnapshot: PassengerSnapshot,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
    captured?: CapturedPayment,
  ): Promise<Booking> {
    if (!flightSnapshot?.segments?.length) {
      throw new BadRequestException('Flight snapshot must contain at least one segment');
    }

    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      const updateResult = await client.booking.updateMany({
        // A captured Stripe intent plus a Duffel order is authoritative. A concurrent
        // stale-worker failure is therefore recoverable, but completed records remain immutable.
        where: {
          id: bookingId,
          status: { in: [BookingStatus.PROCESSING, BookingStatus.FAILED] },
          ...(captured && {
            userId: captured.userId,
            bookingIntentId: captured.bookingIntentId,
            bookingIntent: {
              userId: captured.userId,
              payments: { some: { id: captured.paymentId, status: 'SUCCEEDED' } },
            },
          }),
        },
        data: {
          ...(captured && { paymentId: captured.paymentId }),
          status: BookingStatus.CONFIRMED,
          failureReason: null,
          pnrReference,
          supplierOrderId,
          flightSnapshot: flightSnapshot as unknown as Prisma.InputJsonValue,
          passengerSnapshot: passengerSnapshot as unknown as Prisma.InputJsonValue,
          departureAt: new Date(flightSnapshot.segments[0].departureAt),
          version: { increment: 1 },
        },
      });

      const booking = await client.booking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      if (captured && updateResult.count === 0 && (
        booking.userId !== captured.userId ||
        booking.bookingIntentId !== captured.bookingIntentId ||
        booking.paymentId !== captured.paymentId ||
        (booking.status !== BookingStatus.CONFIRMED && booking.status !== BookingStatus.COMPLETED)
      )) {
        throw new ConflictException('Booking does not match the captured payment');
      }

      if (updateResult.count > 0) {
        events.push(
          new BookingConfirmedEvent({
            bookingId: booking.id,
            eventId: randomUUID(),
            sourceVersion: booking.version,
            status: booking.status,
            timestamp: new Date(),
          }),
        );
      }

      return booking;
    });
  }

  async confirmBooking(
    bookingId: string,
    pnrReference: string,
    supplierOrderId: string,
    flightSnapshot: FlightSnapshot,
    passengerSnapshot: PassengerSnapshot,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
    captured?: CapturedPayment,
  ): Promise<Booking> {
    return this.updateToConfirmed(
      bookingId,
      pnrReference,
      supplierOrderId,
      flightSnapshot,
      passengerSnapshot,
      tx,
      context,
      captured,
    );
  }

  async updateToFailed(
    bookingId: string,
    failureReason: BookingFailureReason,
    flightSnapshot?: FlightSnapshot,
    passengerSnapshot?: PassengerSnapshot,
    departureAt?: Date,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<Booking> {
    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      const updateResult = await client.booking.updateMany({
        where: { id: bookingId, status: BookingStatus.PROCESSING },
        data: {
          status: BookingStatus.FAILED,
          failureReason,
          version: { increment: 1 },
          ...(flightSnapshot
            ? { flightSnapshot: flightSnapshot as unknown as Prisma.InputJsonValue }
            : {}),
          ...(passengerSnapshot
            ? { passengerSnapshot: passengerSnapshot as unknown as Prisma.InputJsonValue }
            : {}),
          ...(departureAt ? { departureAt } : {}),
        },
      });

      const booking = await client.booking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      if (updateResult.count > 0) {
        events.push(
          new BookingFailedEvent({
            bookingId: booking.id,
            eventId: randomUUID(),
            sourceVersion: booking.version,
            status: booking.status,
            failureReason: booking.failureReason ?? failureReason,
            timestamp: new Date(),
          }),
        );
      }

      return booking;
    });
  }

  async failBooking(
    bookingId: string,
    failureReason: BookingFailureReason,
    flightSnapshot?: FlightSnapshot,
    passengerSnapshot?: PassengerSnapshot,
    departureAt?: Date,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<Booking> {
    return this.updateToFailed(
      bookingId,
      failureReason,
      flightSnapshot,
      passengerSnapshot,
      departureAt,
      tx,
      context,
    );
  }

  async applyPipelineOutcome(
    outcome: BookingPipelineOutcome,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<Booking> {
    if (outcome.status === 'CONFIRMED') {
      return context !== undefined
        ? this.updateToConfirmed(
            outcome.bookingId,
            outcome.pnrReference,
            outcome.supplierOrderId,
            outcome.flightSnapshot,
            outcome.passengerSnapshot,
            tx,
            context,
          )
        : this.updateToConfirmed(
            outcome.bookingId,
            outcome.pnrReference,
            outcome.supplierOrderId,
            outcome.flightSnapshot,
            outcome.passengerSnapshot,
            tx,
          );
    } else {
      return context !== undefined
        ? this.updateToFailed(
            outcome.bookingId,
            outcome.category,
            outcome.partialState?.flightSnapshot,
            outcome.partialState?.passengerSnapshot,
            outcome.partialState?.departureAt,
            tx,
            context,
          )
        : this.updateToFailed(
            outcome.bookingId,
            outcome.category,
            outcome.partialState?.flightSnapshot,
            outcome.partialState?.passengerSnapshot,
            outcome.partialState?.departureAt,
            tx,
          );
    }
  }

  async checkAndCompleteBooking(
    bookingOrId: BookingWithRelations | string,
    context?: TransactionEventContext,
  ): Promise<BookingWithRelations> {
    let booking: BookingWithRelations;
    if (typeof bookingOrId === 'string') {
      const client = context?.tx ?? this.prisma;
      const found = await client.booking.findUnique({
        where: { id: bookingOrId },
        include: {
          payment: {
            include: {
              ancillarySelection: {
                include: {
                  seatSelections: true,
                  baggageSelections: true,
                },
              },
            },
          },
          bookingIntent: {
            include: {
              passengers: true,
            },
          },
          activeDisruptionRevision: {
            include: {
              segments: { orderBy: { globalOrder: 'asc' } },
              notificationOutbox: true,
            },
          },
          itineraryRevisions: {
            orderBy: { version: 'desc' },
            take: 1,
            include: { segments: { orderBy: { globalOrder: 'asc' } } },
          },
        },
      });
      if (!found) {
        throw new NotFoundException(`Booking ${bookingOrId} not found`);
      }
      booking = found;
    } else {
      booking = bookingOrId;
    }

    const now = new Date();
    if (booking.status !== BookingStatus.CONFIRMED) return booking;
    const targetTime = await completionTime(context?.tx ?? this.prisma, booking);
    if (targetTime && targetTime <= now) {
      try {
        const localEvents: PublishableEvent[] = [];
        const eventSink: PublishableEvent[] = context ? context.events : localEvents;

        const executeUpdate = async (tx: Prisma.TransactionClient): Promise<boolean> => {
          // Re-fetch the booking inside transaction to make it safe and atomic
          const dbBooking = await tx.booking.findUnique({
            where: { id: booking.id },
            select: {
              status: true,
              disruptionStatus: true,
              activeDisruptionRevisionId: true,
              currentFinalArrivalAt: true,
              departureAt: true,
              flightSnapshot: true,
              version: true,
            },
          });

          if (!dbBooking || dbBooking.status !== BookingStatus.CONFIRMED) {
            return false;
          }

          const dbTargetTime = await completionTime(tx, dbBooking);
          if (!dbTargetTime || dbTargetTime > now) {
            return false;
          }

          const hasActiveDisruption =
            dbBooking.disruptionStatus === DisruptionStatus.DETECTED ||
            dbBooking.disruptionStatus === DisruptionStatus.ACKNOWLEDGED;

          const updateData: Prisma.BookingUpdateInput = {
            status: BookingStatus.COMPLETED,
            version: { increment: 1 },
          };

          if (hasActiveDisruption) {
            updateData.disruptionStatus = DisruptionStatus.RESOLVED;
            updateData.disruptionResolvedReason = 'DEPARTURE_PASSED';
            updateData.disruptionResolvedAt = now;
            updateData.disruptionResolvedByType = DisruptionActorType.SYSTEM;
          }

          // Guard against concurrent status or date changes by including status and date checks in the update filter
          const updated = await tx.booking.updateMany({
            where: {
              id: booking.id,
              status: BookingStatus.CONFIRMED,
              currentFinalArrivalAt: dbBooking.currentFinalArrivalAt,
              departureAt: dbBooking.departureAt,
            },
            data: updateData,
          });

          if (updated.count === 0) {
            return false;
          }

          if (hasActiveDisruption) {
            await tx.disruptionAuditEvent.create({
              data: {
                bookingId: booking.id,
                revisionId: dbBooking.activeDisruptionRevisionId,
                action: 'DEPARTURE_RESOLVED',
                fromStatus: dbBooking.disruptionStatus,
                toStatus: DisruptionStatus.RESOLVED,
                actorType: DisruptionActorType.SYSTEM,
                actorId: null,
                correlationId: `passed-${booking.id}-${now.getTime()}`,
                traceId: `passed-${booking.id}-${now.getTime()}`,
                createdAt: now,
              },
            });
          }

          const committedVersion = (dbBooking.version ?? 1) + 1;
          eventSink.push(
            new BookingCompletedEvent({
              bookingId: booking.id,
              eventId: randomUUID(),
              sourceVersion: committedVersion,
              status: BookingStatus.COMPLETED,
              timestamp: now,
            }),
          );

          return true;
        };

        let didUpdate = false;
        if (context) {
          didUpdate = await executeUpdate(context.tx);
        } else {
          didUpdate = await this.prisma.$transaction(async (tx) => {
            return executeUpdate(tx);
          });
          if (didUpdate && localEvents.length > 0) {
            await this.publisher.publish(localEvents);
          }
        }

        // Sync local object fields only if transaction successfully updated the record
        if (didUpdate) {
          booking.status = BookingStatus.COMPLETED;
          booking.version = (booking.version ?? 1) + 1;
          if (
            booking.disruptionStatus === DisruptionStatus.DETECTED ||
            booking.disruptionStatus === DisruptionStatus.ACKNOWLEDGED
          ) {
            booking.disruptionStatus = DisruptionStatus.RESOLVED;
            booking.disruptionResolvedReason = 'DEPARTURE_PASSED';
            booking.disruptionResolvedAt = now;
            booking.disruptionResolvedByType = DisruptionActorType.SYSTEM;
          }
        }
      } catch (error: unknown) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.logger.error(
          `Failed to update booking ${booking.id} to COMPLETED: ${err.message}`,
          err.stack,
        );
      }
    }
    return booking;
  }

  async completeBooking(
    bookingOrId: BookingWithRelations | string,
    context?: TransactionEventContext,
  ): Promise<BookingWithRelations> {
    return this.checkAndCompleteBooking(bookingOrId, context);
  }

  async claimCancellation(
    bookingId: string,
    userId: string,
    staleThreshold: Date = new Date(Date.now() - 2 * 60 * 1000),
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<{ count: number }> {
    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      // 1. Attempt business status transition to CANCELLATION_PENDING
      const transitionResult = await client.booking.updateMany({
        where: {
          id: bookingId,
          userId,
          status: { in: [BookingStatus.CONFIRMED, BookingStatus.COMPLETED] },
        },
        data: {
          status: BookingStatus.CANCELLATION_PENDING,
          version: { increment: 1 },
        },
      });

      if (transitionResult.count > 0) {
        const booking = await client.booking.findUnique({
          where: { id: bookingId },
          select: { version: true, status: true },
        });

        events.push(
          new BookingCancellationPendingEvent({
            bookingId,
            eventId: randomUUID(),
            sourceVersion: booking?.version ?? 1,
            status: BookingStatus.CANCELLATION_PENDING,
            timestamp: new Date(),
          }),
        );

        return { count: transitionResult.count };
      }

      // 2. Attempt refreshing stale CANCELLATION_PENDING lease
      // Invariant: If already CANCELLATION_PENDING (refreshing stale lease),
      // do NOT increment version and do NOT emit event!
      const refreshResult = await client.booking.updateMany({
        where: {
          id: bookingId,
          userId,
          status: BookingStatus.CANCELLATION_PENDING,
          updatedAt: { lte: staleThreshold },
        },
        data: {
          status: BookingStatus.CANCELLATION_PENDING,
        },
      });

      return { count: refreshResult.count };
    });
  }

  async cancelBooking(
    bookingId: string,
    cancellationStatus: BookingStatus = BookingStatus.CANCELLED_NO_REFUND,
    refundAmount: string = '0.00',
    disruptionResolution?: {
      resolvedByType?: DisruptionActorType;
      resolvedById?: string;
    },
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<{
    count: number;
    hasActiveDisruption: boolean;
    activeDisruptionRevisionId: string | null;
    previousDisruptionStatus: DisruptionStatus | null;
  }> {
    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      const dbBooking = await client.booking.findUnique({
        where: { id: bookingId },
        select: {
          status: true,
          disruptionStatus: true,
          activeDisruptionRevisionId: true,
          version: true,
        },
      });

      if (!dbBooking || dbBooking.status !== BookingStatus.CANCELLATION_PENDING) {
        return {
          count: 0,
          hasActiveDisruption: false,
          activeDisruptionRevisionId: null,
          previousDisruptionStatus: null,
        };
      }

      const hasActiveDisruption =
        dbBooking.disruptionStatus === DisruptionStatus.DETECTED ||
        dbBooking.disruptionStatus === DisruptionStatus.ACKNOWLEDGED;

      const updateData: Prisma.BookingUpdateInput = {
        status: cancellationStatus,
        airlineRefundAmount: refundAmount,
        customerRefundAmount: refundAmount,
        version: { increment: 1 },
      };

      if (hasActiveDisruption) {
        updateData.disruptionStatus = DisruptionStatus.RESOLVED;
        updateData.disruptionResolvedReason = 'BOOKING_CANCELLED';
        updateData.disruptionResolvedAt = new Date();
        updateData.disruptionResolvedByType =
          disruptionResolution?.resolvedByType ?? DisruptionActorType.TRAVELLER;
        if (disruptionResolution?.resolvedById) {
          updateData.disruptionResolvedById = disruptionResolution.resolvedById;
        }
      }

      const result = await client.booking.updateMany({
        where: { id: bookingId, status: BookingStatus.CANCELLATION_PENDING },
        data: updateData,
      });

      if (result.count > 0) {
        const updated = await client.booking.findUnique({
          where: { id: bookingId },
          select: { version: true },
        });

        events.push(
          new BookingCancelledEvent({
            bookingId,
            eventId: randomUUID(),
            sourceVersion: updated?.version ?? (dbBooking.version ?? 1) + 1,
            status: cancellationStatus,
            timestamp: new Date(),
          }),
        );
      }

      return {
        count: result.count,
        hasActiveDisruption,
        activeDisruptionRevisionId: dbBooking.activeDisruptionRevisionId,
        previousDisruptionStatus: dbBooking.disruptionStatus,
      };
    });
  }

  /**
   * Updates booking refund status with no-op idempotency and audit event emission.
   *
   * Enforces the no-op invariant:
   * - If current.status === targetStatus: returns { count: 0, updatedBooking: current } (no version bump, no event).
   * - If different: updates status with version increment, emits BookingRefundUpdatedEvent, returns { count: 1, updatedBooking }.
   */
  async updateBookingRefundStatus(
    bookingId: string,
    targetStatus: BookingStatus,
    refundStatus: string = 'SUCCEEDED',
    reason?: string,
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<{ count: number; updatedBooking?: Booking }> {
    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      let current = await client.booking.findUnique({
        where: { id: bookingId },
      });

      if (!current) {
        throw new NotFoundException('Booking not found');
      }

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (current.status === targetStatus) {
          return { count: 0, updatedBooking: current };
        }

        const allowedSources = ALLOWED_REFUND_SOURCE_STATUSES[targetStatus];
        if (allowedSources && !allowedSources.includes(current.status)) {
          throw new ConflictException(
            `Cannot transition booking ${bookingId} from ${current.status} to ${targetStatus}`,
          );
        }

        const updateResult = await client.booking.updateMany({
          where: {
            id: bookingId,
            status: current.status,
            version: current.version,
          },
          data: {
            status: targetStatus,
            version: { increment: 1 },
          },
        });

        if (updateResult.count === 0) {
          const reloaded = await client.booking.findUnique({ where: { id: bookingId } });
          if (!reloaded) {
            throw new NotFoundException('Booking not found');
          }
          if (reloaded.status === targetStatus) {
            return { count: 0, updatedBooking: reloaded };
          }
          if (allowedSources && !allowedSources.includes(reloaded.status)) {
            throw new ConflictException(
              `Cannot transition booking ${bookingId} from reloaded status ${reloaded.status} to ${targetStatus}`,
            );
          }
          if (attempt < 3) {
            current = reloaded;
            continue;
          }
          throw new ConflictException(
            'Concurrent booking mutation detected during refund status update',
          );
        }

        const updatedBooking = await client.booking.findUnique({
          where: { id: bookingId },
        });

        events.push(
          new BookingRefundUpdatedEvent({
            bookingId,
            eventId: randomUUID(),
            sourceVersion: updatedBooking?.version ?? (current.version ?? 1) + 1,
            status: targetStatus,
            refundStatus,
            reason,
            timestamp: new Date(),
          }),
        );

        return { count: 1, updatedBooking: updatedBooking ?? undefined };
      }

      throw new ConflictException(
        'Concurrent booking mutation detected during refund status update',
      );
    });
  }

  async recordRecoveryOutcome(
    bookingId: string,
    outcome: 'CONFIRMED' | 'FAILED',
    details?: {
      pnrReference?: string;
      supplierOrderId?: string;
      failureReason?: BookingFailureReason;
      flightSnapshot?: FlightSnapshot;
      passengerSnapshot?: PassengerSnapshot;
      departureAt?: Date;
      recoveryOutcome?: string;
    },
    tx?: Prisma.TransactionClient,
    context?: TransactionEventContext,
  ): Promise<Booking> {
    const { tx: resolvedTx, context: resolvedContext } = resolveTxAndContext(tx, context);

    return this.executeMutation(resolvedContext, resolvedTx, async (client, events) => {
      let updateResult: { count: number };
      const recoveryOutcome =
        details?.recoveryOutcome ??
        (outcome === 'CONFIRMED' ? 'CONFIRMED_AFTER_PROCESSING' : 'FAILED_AFTER_PROCESSING');

      if (outcome === 'CONFIRMED') {
        updateResult = await client.booking.updateMany({
          where: { id: bookingId, status: { in: [BookingStatus.PROCESSING, BookingStatus.FAILED] } },
          data: {
            status: BookingStatus.CONFIRMED,
            failureReason: null,
            ...(details?.pnrReference ? { pnrReference: details.pnrReference } : {}),
            ...(details?.supplierOrderId
              ? { supplierOrderId: details.supplierOrderId }
              : {}),
            ...(details?.flightSnapshot
              ? { flightSnapshot: details.flightSnapshot as unknown as Prisma.InputJsonValue }
              : {}),
            ...(details?.passengerSnapshot
              ? { passengerSnapshot: details.passengerSnapshot as unknown as Prisma.InputJsonValue }
              : {}),
            ...(details?.departureAt ? { departureAt: details.departureAt } : {}),
            version: { increment: 1 },
          },
        });
      } else {
        updateResult = await client.booking.updateMany({
          where: { id: bookingId, status: BookingStatus.PROCESSING },
          data: {
            status: BookingStatus.FAILED,
            failureReason: details?.failureReason ?? BookingFailureReason.SYSTEM_ERROR,
            version: { increment: 1 },
            ...(details?.flightSnapshot
              ? { flightSnapshot: details.flightSnapshot as unknown as Prisma.InputJsonValue }
              : {}),
            ...(details?.passengerSnapshot
              ? { passengerSnapshot: details.passengerSnapshot as unknown as Prisma.InputJsonValue }
              : {}),
            ...(details?.departureAt ? { departureAt: details.departureAt } : {}),
          },
        });
      }

      const booking = await client.booking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      if (updateResult.count > 0) {
        events.push(
          new BookingRecoveryResolvedEvent({
            bookingId: booking.id,
            eventId: randomUUID(),
            sourceVersion: booking.version,
            status: booking.status,
            recoveryOutcome,
            timestamp: new Date(),
          }),
        );
      }

      return booking;
    });
  }
}
