import { PrismaClient, BookingStatus, RefundStatus } from '@prisma/client';
import { Logger } from '@nestjs/common';
import {
  BackfillStats,
  BackfillLogger,
  BackfillOptions,
  BookingWithRelations,
  LegacyRefundBookingIdColumnMissingError,
  assertLegacyRefundBookingIdColumn,
  findLegacyRefundsForBooking,
  QuarantineReason,
  DATA_QUALITY_OR_INVARIANT_QUARANTINE_REASONS,
  deriveObligationAmounts,
} from './refund-obligation-rules';
import { linkRefundLedgers } from './link-refund-ledgers';
export {
  BackfillStats,
  BackfillTelemetry,
  BackfillLogger,
  BackfillOptions,
  BookingWithRelations,
  RefundWithRelations,
  LegacyRefundBookingIdColumnMissingError,
  ACCOUNT_PLATFORM_REVENUE,
  ACCOUNT_CUSTOMER_RECEIVABLE,
  toMinorUnits,
  deriveObligationAmounts,
  LedgerValidationResult,
  validateLedgerPair,
} from './refund-obligation-rules';

export async function backfillCancellationRefundObligations(
  options?: BackfillOptions,
): Promise<BackfillStats> {
  const prisma = options?.prisma ?? new PrismaClient();
  const shouldDisconnect = !options?.prisma;
  const chunkSize = options?.chunkSize ?? 50;
  const logger: BackfillLogger =
    options?.logger ?? new Logger('CancellationRefundObligationBackfill');

  const stats: BackfillStats = {
    processedBookings: 0,
    obligationsCreated: 0,
    obligationsUpdated: 0,
    refundsLinked: 0,
    ledgerEntriesLinked: 0,
    quarantined: 0,
    mismatches: 0,
    errors: 0,
  };

  const quarantine = (reason: QuarantineReason): void => {
    stats.quarantined++;
    if (DATA_QUALITY_OR_INVARIANT_QUARANTINE_REASONS.has(reason)) {
      stats.mismatches++;
    }
    logger.warn({
      message: 'refund_obligation_backfill',
      outcome: 'QUARANTINED',
      reason,
    });
  };

  try {
    await assertLegacyRefundBookingIdColumn(prisma);
    logger.log({ message: 'refund_obligation_backfill', outcome: 'STARTED' });

    // =========================================================================
    // Phase 1: Cursor pagination over Bookings
    // =========================================================================
    let lastBookingId: string | undefined = undefined;

    while (true) {
      const bookings: BookingWithRelations[] = await prisma.booking.findMany({
        take: chunkSize,
        skip: lastBookingId ? 1 : 0,
        cursor: lastBookingId ? { id: lastBookingId } : undefined,
        orderBy: { id: 'asc' },
        include: {
          cancellationRefundObligation: true,
          payment: true,
        },
      });

      if (bookings.length === 0) {
        break;
      }

      for (const booking of bookings) {
        lastBookingId = booking.id;
        stats.processedBookings++;

        try {
          const legacyRefunds = await findLegacyRefundsForBooking(prisma, booking.id);
          if (legacyRefunds.length > 1) {
            quarantine('AMBIGUOUS_LEGACY_REFUND');
            continue;
          }
          const legacyRefund = legacyRefunds[0] ?? null;

          const hasCancellationContext =
            booking.cancellationRefundObligation !== null ||
            legacyRefund !== null ||
            booking.status === BookingStatus.CANCELLED_AND_REFUNDED ||
            booking.status === BookingStatus.CANCELLED_PENDING_REFUND ||
            booking.status === BookingStatus.CANCELLED_NO_REFUND;

          if (!hasCancellationContext) {
            continue;
          }

          if (!booking.paymentId) {
            quarantine('MISSING_PAYMENT');
            continue;
          }

          if (booking.payment && booking.payment.id !== booking.paymentId) {
            quarantine('BOOKING_PAYMENT_MISMATCH');
            continue;
          }

          if (legacyRefund?.paymentId && booking.paymentId !== legacyRefund.paymentId) {
            quarantine('LEGACY_REFUND_PAYMENT_MISMATCH');
            continue;
          }

          if (
            booking.payment &&
            booking.currency.toUpperCase() !== booking.payment.currency.toUpperCase()
          ) {
            quarantine('BOOKING_PAYMENT_CURRENCY_MISMATCH');
            continue;
          }

          if (
            legacyRefund &&
            booking.currency.toUpperCase() !== legacyRefund.currency.toUpperCase()
          ) {
            quarantine('LEGACY_REFUND_CURRENCY_MISMATCH');
            continue;
          }

          // Derive obligation amounts using unified helper
          const { totalAmount: totalAmountMinor, airlineRefundAmount: airlineRefundAmountMinor } =
            deriveObligationAmounts(booking);

          if (
            totalAmountMinor === null ||
            airlineRefundAmountMinor === null ||
            totalAmountMinor < 0 ||
            airlineRefundAmountMinor < 0
          ) {
            quarantine('INVALID_OBLIGATION_AMOUNT');
            continue;
          }

          if (booking.payment && totalAmountMinor > booking.payment.amount) {
            quarantine('OBLIGATION_EXCEEDS_PAYMENT');
            continue;
          }

          // Cumulative Over-Refund verification per data-model.md L216
          if (booking.payment) {
            const refundSum = await prisma.refund.aggregate({
              where: {
                paymentId: booking.payment.id,
                status: RefundStatus.SUCCEEDED,
              },
              _sum: { amount: true },
            });
            const cumulativeRefunded = refundSum._sum.amount ?? 0;
            if (cumulativeRefunded > booking.payment.amount) {
              quarantine('PAYMENT_OVER_REFUND');
              continue;
            }
          }

          const normalizedCurrency = booking.currency.toUpperCase();
          let obligationId: string;

          if (booking.cancellationRefundObligation) {
            const existing = booking.cancellationRefundObligation;
            const needsUpdate =
              existing.totalAmount !== totalAmountMinor ||
              existing.airlineRefundAmount !== airlineRefundAmountMinor ||
              existing.paymentId !== booking.paymentId ||
              existing.currency.toUpperCase() !== normalizedCurrency;

            if (needsUpdate) {
              await prisma.cancellationRefundObligation.update({
                where: { id: existing.id },
                data: {
                  totalAmount: totalAmountMinor,
                  airlineRefundAmount: airlineRefundAmountMinor,
                  paymentId: booking.paymentId,
                  currency: normalizedCurrency,
                },
              });
              stats.obligationsUpdated++;
            }
            obligationId = existing.id;
          } else {
            const created = await prisma.cancellationRefundObligation.create({
              data: {
                bookingId: booking.id,
                paymentId: booking.paymentId,
                totalAmount: totalAmountMinor,
                airlineRefundAmount: airlineRefundAmountMinor,
                currency: normalizedCurrency,
              },
            });
            stats.obligationsCreated++;
            obligationId = created.id;
          }

          if (legacyRefund && legacyRefund.cancellationRefundObligationId !== obligationId) {
            await prisma.refund.update({
              where: { id: legacyRefund.id },
              data: {
                cancellationRefundObligationId: obligationId,
              },
            });
            stats.refundsLinked++;
          }
        } catch (err: unknown) {
          stats.errors++;
          logger.error({
            message: 'refund_obligation_backfill',
            outcome: 'FAILED',
            reason: 'BOOKING_PROCESSING_FAILURE',
          });
        }
      }
    }

    // =========================================================================
    // Phase 2: Cursor pagination over Refunds (Obligation & Ledger linking)
    // =========================================================================
    await linkRefundLedgers(prisma, chunkSize, stats, logger, quarantine);

    logger.log({
      message: 'refund_obligation_backfill',
      outcome: 'COMPLETED',
      processedBookings: stats.processedBookings,
      obligationsCreated: stats.obligationsCreated,
      obligationsUpdated: stats.obligationsUpdated,
      refundsLinked: stats.refundsLinked,
      ledgerEntriesLinked: stats.ledgerEntriesLinked,
      quarantined: stats.quarantined,
      mismatches: stats.mismatches,
      errors: stats.errors,
    });

    return stats;
  } finally {
    if (shouldDisconnect) {
      await prisma.$disconnect();
    }
  }
}

if (require.main === module) {
  const prisma = new PrismaClient();
  const logger = new Logger('CancellationRefundObligationBackfill');
  backfillCancellationRefundObligations({ prisma, logger })
    .then(async (stats) => {
      await prisma.$disconnect();
      process.exit(stats.errors > 0 ? 1 : 0);
    })
    .catch(async (error: unknown) => {
      logger.error({
        message: 'refund_obligation_backfill',
        outcome: 'FAILED',
        reason:
          error instanceof LegacyRefundBookingIdColumnMissingError
            ? 'PRE_CONTRACT_SCHEMA_GUARD_FAILED'
            : 'FATAL_PROCESSING_FAILURE',
      });
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}
