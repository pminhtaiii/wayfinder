import { completionTime } from '@/booking-management/airport-time';
import { Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { BookingStatus, DisruptionActorType, DisruptionStatus, Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  BookingCompletedEvent,
  BookingEventPublisherService,
  PublishableEvent,
  TransactionEventContext,
} from '@/domain-events';
import { BookingWithRelations } from './booking-lifecycle.types';

export async function checkAndCompleteBooking(
  prisma: PrismaService,
  publisher: BookingEventPublisherService,
  logger: Logger,
  bookingOrId: BookingWithRelations | string,
  context?: TransactionEventContext,
): Promise<BookingWithRelations> {
  let booking: BookingWithRelations;
  if (typeof bookingOrId === 'string') {
    const client = context?.tx ?? prisma;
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
  const targetTime = await completionTime(context?.tx ?? prisma, booking);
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
        didUpdate = await prisma.$transaction(async (tx) => {
          return executeUpdate(tx);
        });
        if (didUpdate && localEvents.length > 0) {
          await publisher.publish(localEvents);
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
      logger.error(
        `Failed to update booking ${booking.id} to COMPLETED: ${err.message}`,
        err.stack,
      );
    }
  }
  return booking;
}
