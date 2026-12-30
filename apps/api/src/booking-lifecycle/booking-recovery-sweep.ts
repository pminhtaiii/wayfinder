import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { BookingStatus } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { CacheService } from '@/cache/cache.service';
import { BookingLifecycleService } from './booking-lifecycle.service';
import { BookingWithRelations } from './booking-lifecycle.types';

export const STALE_THRESHOLD_MS = 15 * 60 * 1000;

const BOOKING_RECOVERY_INCLUDE = {
  fulfillmentWorkflow: { select: { id: true } },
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
      fulfillmentWorkflow: { select: { id: true } },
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
} as const;
export class BookingRecoverySweep {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheService: CacheService,
    private readonly bookingLifecycleService: BookingLifecycleService,
    private readonly logger: Logger,
  ) {}

  async reconcileBookingWithLock(
    bookingId: string,
    reconcile: (
      booking: BookingWithRelations,
      lock: { lockKey: string; token: string },
    ) => Promise<BookingWithRelations>,
  ): Promise<void> {
    try {
      const token = randomUUID();
      const lockKey = 'booking:recon:lock:' + bookingId;
      const acquired = await this.cacheService.acquireLock(lockKey, token, 300);
      if (!acquired) {
        this.logger.log(
          `Reconciliation lock collision for booking ${bookingId}; skipping attempt.`,
        );
        return;
      }

      try {
        const deferKey = `booking:recovery:defer:${bookingId}`;
        if ((await this.cacheService.getTtl(deferKey)) > 0) {
          this.logger.log(
            `Booking ${bookingId} is deferred from stale recovery until its retry time; skipping.`,
          );
          return;
        }

        const booking = await this.prisma.booking.findUnique({
          where: { id: bookingId },
          include: BOOKING_RECOVERY_INCLUDE,
        });

        if (!booking) {
          this.logger.warn(
            `Booking ${bookingId} not found during locked reconciliation; skipping.`,
          );
          return;
        }

        // The legacy cache lock cannot fence a fulfillment workflow claim.
        if (booking.fulfillmentWorkflow || booking.bookingIntent?.fulfillmentWorkflow) return;

        const staleThreshold = new Date(Date.now() - STALE_THRESHOLD_MS);
        if (booking.status !== BookingStatus.PROCESSING || booking.createdAt > staleThreshold) {
          this.logger.log(
            `Booking ${bookingId} is not eligible for stale processing recovery (status: ${booking.status}); skipping.`,
          );
          return;
        }

        await reconcile(booking as unknown as BookingWithRelations, {
          lockKey,
          token,
        });
      } finally {
        await this.cacheService.releaseLock(lockKey, token);
      }
    } catch (e: unknown) {
      const error = e instanceof Error ? e : new Error(String(e));
      this.logger.error(
        `[reconcileBookingWithLock] Error during locked reconciliation for booking ${bookingId}: ${error.message}`,
        error.stack,
      );
    }
  }
  async sweepUncompletedBookings(): Promise<void> {
    this.logger.log('Running CONFIRMED -> COMPLETED bookings sweeper');
    const pastBookings = await this.prisma.booking.findMany({
      where: {
        status: BookingStatus.CONFIRMED,
        departureAt: { lte: new Date() },
      },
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

    for (const booking of pastBookings) {
      try {
        await this.bookingLifecycleService.checkAndCompleteBooking(
          booking as unknown as BookingWithRelations,
        );
      } catch (e: unknown) {
        const error = e instanceof Error ? e : new Error(String(e));
        this.logger.error(
          `Failed to complete booking ${booking.id}: ${error.message}`,
          error.stack,
        );
      }
    }
  }
}
