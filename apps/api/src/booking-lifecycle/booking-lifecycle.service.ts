import {
  BadRequestException,
  ConflictException,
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
  BookingConfirmedEvent,
  BookingFailedEvent,
  BookingRecoveryResolvedEvent,
  BookingRefundUpdatedEvent,
  BookingEventPublisherService,
  PublishableEvent,
  TransactionEventContext,
} from '@/domain-events';
import { BookingPipelineOutcome, BookingWithRelations } from './booking-lifecycle.types';

import { createBooking } from './create-booking';
import { checkAndCompleteBooking } from './complete-booking';
import { claimCancellation, cancelBooking } from './cancellation-transitions';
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

export const ALLOWED_REFUND_SOURCE_STATUSES: Partial<
  Record<BookingStatus, readonly BookingStatus[]>
> = {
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
    return createBooking(
      this.prisma,
      this.publisher,
      userId,
      bookingId,
      bookingIntentId,
      paymentId,
      context,
      flightSnapshot,
    );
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

      if (
        captured &&
        updateResult.count === 0 &&
        (booking.userId !== captured.userId ||
          booking.bookingIntentId !== captured.bookingIntentId ||
          booking.paymentId !== captured.paymentId ||
          (booking.status !== BookingStatus.CONFIRMED &&
            booking.status !== BookingStatus.COMPLETED))
      ) {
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
    return checkAndCompleteBooking(this.prisma, this.publisher, this.logger, bookingOrId, context);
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

    return this.executeMutation(resolvedContext, resolvedTx, (client, events) =>
      claimCancellation(client, events, bookingId, userId, staleThreshold),
    );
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

    return this.executeMutation(resolvedContext, resolvedTx, (client, events) =>
      cancelBooking(
        client,
        events,
        bookingId,
        cancellationStatus,
        refundAmount,
        disruptionResolution,
      ),
    );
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
          where: {
            id: bookingId,
            status: { in: [BookingStatus.PROCESSING, BookingStatus.FAILED] },
          },
          data: {
            status: BookingStatus.CONFIRMED,
            failureReason: null,
            ...(details?.pnrReference ? { pnrReference: details.pnrReference } : {}),
            ...(details?.supplierOrderId ? { supplierOrderId: details.supplierOrderId } : {}),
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
