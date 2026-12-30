import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { DuffelRecoveryService } from '@/supplier/order/duffel-recovery.service';
import { SyncClaimService } from './sync-claim.service';
import { BookingEventPublisherService } from '@/domain-events/booking-event-publisher.service';
import { PublishableEvent } from '@/domain-events';
import { normalizeDuffelOrder, normalizeFlightSegments } from '../domain/itinerary-normalizer';
import { generateItineraryFingerprint } from '../domain/itinerary-fingerprint';
import { ItineraryRevisionSource } from '@prisma/client';
import { FlightSegmentSnapshot } from '@shared/booking-types';
import * as crypto from 'crypto';
import { SyncResult, persistSupplierRevision } from './supplier-revision';
export { SyncResult } from './supplier-revision';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

@Injectable()
export class SupplierSyncService {
  private readonly logger = new Logger(SupplierSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly duffelRecoveryService: DuffelRecoveryService,
    private readonly syncClaimService: SyncClaimService,
    private readonly publisher: BookingEventPublisherService,
  ) {}

  /**
   * Authoritative supplier synchronization transaction.
   * Compares the latest supplier order against database state.
   */
  async syncBooking(
    bookingId: string,
    source: ItineraryRevisionSource,
    sourceEventId?: string,
  ): Promise<SyncResult> {
    const correlationId =
      sourceEventId ||
      `sync-${crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(7)}`;
    this.logger.log(
      `Starting sync for booking ${bookingId} with correlation ${correlationId} and source ${source}`,
    );

    // 1. Acquire Claim Lock
    const token = await this.syncClaimService.acquireClaim(bookingId);
    if (!token) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        select: { status: true, supplierOrderId: true },
      });

      if (!booking || booking.status !== 'CONFIRMED' || !booking.supplierOrderId) {
        this.logger.warn(
          `Failed to acquire lock for booking ${bookingId} (permanently ineligible: status=${booking?.status}). Correlation: ${correlationId}`,
        );
        return { status: 'SKIPPED_INELIGIBLE' };
      }

      this.logger.warn(
        `Failed to acquire lock for booking ${bookingId} (transient lock conflict). Correlation: ${correlationId}`,
      );
      return { status: 'SKIPPED_LOCKED' };
    }

    try {
      // 2. Fetch Booking for Order ID
      const booking = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        include: {
          itineraryRevisions: {
            orderBy: { version: 'desc' },
            take: 1,
            include: { segments: true },
          },
        },
      });

      if (!booking || booking.status !== 'CONFIRMED' || !booking.supplierOrderId) {
        this.logger.warn(
          `Booking ${bookingId} is not eligible for synchronization. Status: ${booking?.status}. Correlation: ${correlationId}`,
        );
        await this.syncClaimService.releaseClaim(bookingId, token);
        return { status: 'SKIPPED_INELIGIBLE' };
      }

      // 3. Fetch Full Duffel Order outside the transaction
      const order = await this.duffelRecoveryService.retrieveCompleteOrder(booking.supplierOrderId);
      if (!isRecord(order)) {
        throw new Error(`Duffel order not found for orderId ${booking.supplierOrderId}`);
      }

      // Check if order is cancelled on Duffel
      const cancellation = isRecord(order.cancellation) ? order.cancellation : undefined;
      const isDuffelCancelled = !!order.cancelled_at || cancellation?.confirmed_at != null;

      // 4. Normalize itinerary and calculate fingerprint
      const normalizedSegments = normalizeDuffelOrder(order);
      const newFingerprint = generateItineraryFingerprint(normalizedSegments);

      // Compare with the latest stored revision or original flightSnapshot
      const latestRev = booking.itineraryRevisions[0];
      let prevFingerprint = '';
      if (latestRev) {
        prevFingerprint = latestRev.fingerprint;
      } else {
        const flightSnapshot = booking.flightSnapshot as Record<string, unknown> | null;
        const segments =
          flightSnapshot && Array.isArray(flightSnapshot.segments)
            ? (flightSnapshot.segments as unknown as FlightSegmentSnapshot[])
            : [];
        const origSegments = normalizeFlightSegments(segments);
        prevFingerprint = generateItineraryFingerprint(origSegments);
      }

      // 5. Compare fingerprint and handle unchanged case
      if (newFingerprint === prevFingerprint && !isDuffelCancelled) {
        this.logger.log(
          `Fingerprint unchanged for booking ${bookingId}. Retaining current revision. Correlation: ${correlationId}`,
        );
        const now = new Date();
        await this.prisma.booking.updateMany({
          where: { id: bookingId, syncLockToken: token },
          data: {
            lastSupplierSyncedAt: now,
            syncLockedAt: null,
            syncLockToken: null,
          },
        });
        return { status: 'NO_CHANGE' };
      }

      // 6. Execute db writes in a short transaction
      let attempts = 0;
      while (attempts < 3) {
        let eventsToPublish: PublishableEvent[] = [];
        try {
          const result = await this.prisma.$transaction(
            async (tx): Promise<SyncResult> => {
              const context = this.publisher.createContext(tx);
              const result = await persistSupplierRevision(tx, context.events, this.logger, {
                bookingId,
                token,
                correlationId,
                source,
                sourceEventId,
                isDuffelCancelled,
                normalizedSegments,
                newFingerprint,
              });
              if (result.status === 'REVISION_CREATED') eventsToPublish = context.events;
              return result;
            },
            { timeout: 15000, maxWait: 10000 },
          );

          if (eventsToPublish.length > 0) {
            await this.publisher.publish(eventsToPublish);
          }

          return result;
        } catch (txError: unknown) {
          const errWithCode = txError as { code?: string; meta?: { target?: string[] } };
          if (errWithCode.code === 'P2002') {
            const targets = errWithCode.meta?.target;
            if (targets?.includes('version')) {
              attempts++;
              this.logger.warn(
                `Version collision on booking ${bookingId}, retrying transaction (attempt ${attempts}/3). Correlation: ${correlationId}`,
              );
              continue;
            }
          }
          throw txError;
        }
      }

      throw new Error(
        `Max transaction retry attempts reached for booking ${bookingId} due to version collisions.`,
      );
    } catch (error) {
      if (this.isBudgetBlockedError(error)) {
        if (token) {
          await this.syncClaimService.releaseClaim(bookingId, token);
        }
        throw error;
      }

      // Conditionally release claim lock on failure, set backoff, retain stale coverage
      const errMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Synchronization failed for booking ${bookingId}: ${errMessage}. Correlation: ${correlationId}`,
        error instanceof Error ? error.stack : undefined,
      );
      if (token) {
        try {
          const backoffTime = new Date(Date.now() + 15 * 60 * 1000); // 15 min backoff
          await this.prisma.booking.updateMany({
            where: { id: bookingId, syncLockToken: token },
            data: {
              syncLockedAt: null,
              syncLockToken: null,
              nextSupplierSyncAt: backoffTime,
            },
          });
        } catch (releaseErr: unknown) {
          const releaseErrMessage =
            releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
          this.logger.error(
            `Failed to conditionally release lock on failure for booking ${bookingId}: ${releaseErrMessage}`,
          );
        }
      }
      throw error;
    }
  }

  isBudgetBlockedError(error: unknown): boolean {
    const rateLimitCodes = new Set([
      'RATE_LIMIT_EXCEEDED',
      'UPSTREAM_RATE_LIMITED',
      'BUDGET_EXHAUSTED',
      'BUDGET_UNAVAILABLE',
      'UPSTREAM_UNAVAILABLE',
    ]);

    if (error instanceof HttpException) {
      if (error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        return true;
      }
      const response = error.getResponse();
      if (typeof response === 'object' && response !== null && 'code' in response) {
        return rateLimitCodes.has(String((response as Record<string, unknown>).code));
      }
    }

    if (typeof error === 'object' && error !== null) {
      const err = error as Record<string, unknown>;
      if (err.status === 429 || err.statusCode === 429) {
        return true;
      }
      if (typeof err.code === 'string' && rateLimitCodes.has(err.code)) {
        return true;
      }
      if (typeof err.response === 'object' && err.response !== null && 'code' in err.response) {
        return rateLimitCodes.has(String((err.response as Record<string, unknown>).code));
      }
    }

    return false;
  }
}
