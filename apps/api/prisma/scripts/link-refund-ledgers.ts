import { PrismaClient, RefundStatus, Prisma } from '@prisma/client';
import {
  BackfillStats,
  BackfillLogger,
  RefundWithRelations,
  findLegacyBookingIdForRefund,
  QuarantineReason,
  deriveObligationAmounts,
  validateLedgerPair,
} from './refund-obligation-rules';

export async function linkRefundLedgers(
  prisma: PrismaClient,
  chunkSize: number,
  stats: BackfillStats,
  logger: BackfillLogger,
  quarantine: (reason: QuarantineReason) => void,
): Promise<void> {
  let lastRefundId: string | undefined = undefined;

  while (true) {
    const refunds: RefundWithRelations[] = await prisma.refund.findMany({
      take: chunkSize,
      skip: lastRefundId ? 1 : 0,
      cursor: lastRefundId ? { id: lastRefundId } : undefined,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        payment: true,
        cancellationRefundObligation: true,
        ledgerEntries: true,
      },
    });

    if (refunds.length === 0) {
      break;
    }

    for (const refund of refunds) {
      lastRefundId = refund.id;

      try {
        // Cumulative Over-Refund verification per data-model.md L216
        if (refund.payment) {
          const refundSum = await prisma.refund.aggregate({
            where: {
              paymentId: refund.payment.id,
              status: RefundStatus.SUCCEEDED,
            },
            _sum: { amount: true },
          });
          const cumulativeRefunded = refundSum._sum.amount ?? 0;
          if (cumulativeRefunded > refund.payment.amount) {
            quarantine('PAYMENT_OVER_REFUND');
            continue;
          }
        }

        // 1. Link cancellationRefundObligationId if missing but refund has the
        // pre-contract bookingId column. The compatibility read is deliberate:
        // Refund.bookingId is absent from the contracted Prisma schema.
        const legacyBookingId = await findLegacyBookingIdForRefund(prisma, refund.id);
        if (legacyBookingId && !refund.cancellationRefundObligationId) {
          const obligation = await prisma.cancellationRefundObligation.findUnique({
            where: { bookingId: legacyBookingId },
          });

          if (obligation) {
            if (
              obligation.paymentId !== refund.paymentId ||
              obligation.currency.toUpperCase() !== refund.currency.toUpperCase()
            ) {
              quarantine('REFUND_OBLIGATION_MISMATCH');
            } else {
              const linkResult = await prisma.$transaction(async (tx) => {
                const existingObligationRefunds = await tx.refund.aggregate({
                  where: {
                    cancellationRefundObligationId: obligation.id,
                    status: RefundStatus.SUCCEEDED,
                    id: { not: refund.id },
                  },
                  _sum: { amount: true },
                });
                const currentObligationRefunded = existingObligationRefunds._sum.amount ?? 0;
                const prospectiveObligationTotal =
                  refund.status === RefundStatus.SUCCEEDED
                    ? currentObligationRefunded + refund.amount
                    : currentObligationRefunded;

                if (prospectiveObligationTotal > obligation.totalAmount) {
                  return {
                    success: false,
                    currentObligationRefunded,
                    totalAmount: obligation.totalAmount,
                  };
                }

                await tx.refund.update({
                  where: { id: refund.id },
                  data: { cancellationRefundObligationId: obligation.id },
                });

                return { success: true };
              });

              if (linkResult.success) {
                stats.refundsLinked++;
              } else {
                quarantine('OBLIGATION_OVER_REFUND');
              }
            }
          } else {
            const booking = await prisma.booking.findUnique({
              where: { id: legacyBookingId },
              include: { payment: true },
            });

            if (
              booking &&
              booking.paymentId &&
              booking.paymentId === refund.paymentId &&
              booking.currency.toUpperCase() === refund.currency.toUpperCase()
            ) {
              const { totalAmount: totalMinor, airlineRefundAmount: airlineMinor } =
                deriveObligationAmounts(booking);

              if (
                totalMinor !== null &&
                airlineMinor !== null &&
                totalMinor >= 0 &&
                airlineMinor >= 0
              ) {
                if (refund.status === RefundStatus.SUCCEEDED && refund.amount > totalMinor) {
                  quarantine('REFUND_EXCEEDS_OBLIGATION');
                } else {
                  const createResult = await prisma.$transaction(async (tx) => {
                    let obligationRecord = await tx.cancellationRefundObligation.findUnique({
                      where: { bookingId: booking.id },
                    });

                    let createdNew = false;
                    if (!obligationRecord) {
                      obligationRecord = await tx.cancellationRefundObligation.create({
                        data: {
                          bookingId: booking.id,
                          paymentId: refund.paymentId,
                          totalAmount: totalMinor,
                          airlineRefundAmount: airlineMinor,
                          currency: refund.currency.toUpperCase(),
                        },
                      });
                      createdNew = true;
                    } else {
                      const existingObligationRefunds = await tx.refund.aggregate({
                        where: {
                          cancellationRefundObligationId: obligationRecord.id,
                          status: RefundStatus.SUCCEEDED,
                          id: { not: refund.id },
                        },
                        _sum: { amount: true },
                      });
                      const currentRefunded = existingObligationRefunds._sum.amount ?? 0;
                      const prospective =
                        refund.status === RefundStatus.SUCCEEDED
                          ? currentRefunded + refund.amount
                          : currentRefunded;
                      if (prospective > obligationRecord.totalAmount) {
                        return {
                          success: false,
                          currentRefunded,
                          totalAmount: obligationRecord.totalAmount,
                        };
                      }
                    }

                    await tx.refund.update({
                      where: { id: refund.id },
                      data: { cancellationRefundObligationId: obligationRecord.id },
                    });

                    return { success: true, createdNew };
                  });

                  if (createResult.success) {
                    if (createResult.createdNew) {
                      stats.obligationsCreated++;
                    }
                    stats.refundsLinked++;
                  } else {
                    quarantine('OBLIGATION_OVER_REFUND');
                  }
                }
              } else {
                quarantine('INVALID_OBLIGATION_AMOUNT');
              }
            } else {
              quarantine('REFUND_BOOKING_MISMATCH');
            }
          }
        }

        // 2. Backfill & assert LedgerEntry linkage for SUCCEEDED refunds
        if (refund.status === RefundStatus.SUCCEEDED) {
          const linkedEntries = await prisma.ledgerEntry.findMany({
            where: { refundTransactionId: refund.id },
          });

          if (linkedEntries.length > 0) {
            // Validate existing linked entries for double-entry ledger balance
            const validation = validateLedgerPair(linkedEntries, refund.amount, refund.currency);

            if (!validation.isValid) {
              quarantine('LEDGER_INVARIANT_FAILURE');
            }
          } else {
            // Find candidate unlinked ledger entries for this payment
            const unlinkedEntries = await prisma.ledgerEntry.findMany({
              where: {
                paymentId: refund.paymentId,
                refundTransactionId: null,
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            });

            // Group candidate entries by transactionId
            const grouped = new Map<string, typeof unlinkedEntries>();
            for (const entry of unlinkedEntries) {
              const group = grouped.get(entry.transactionId) || [];
              group.push(entry);
              grouped.set(entry.transactionId, group);
            }

            type ValidPair = {
              transactionId: string;
              debitEntry: (typeof unlinkedEntries)[0];
              creditEntry: (typeof unlinkedEntries)[0];
            };

            const validPairs: ValidPair[] = [];

            for (const [txId, entries] of grouped.entries()) {
              const validation = validateLedgerPair(entries, refund.amount, refund.currency);
              if (validation.isValid && validation.debitEntry && validation.creditEntry) {
                validPairs.push({
                  transactionId: txId,
                  debitEntry: validation.debitEntry,
                  creditEntry: validation.creditEntry,
                });
              }
            }

            if (validPairs.length === 0) {
              quarantine('MISSING_LEDGER_PAIR');
            } else if (validPairs.length > 1) {
              quarantine('AMBIGUOUS_LEDGER_PAIR');
            } else {
              const pair = validPairs[0];
              const [debitRes, creditRes] = await prisma.$transaction([
                prisma.ledgerEntry.updateMany({
                  where: { id: pair.debitEntry.id, refundTransactionId: null },
                  data: { refundTransactionId: refund.id },
                }),
                prisma.ledgerEntry.updateMany({
                  where: { id: pair.creditEntry.id, refundTransactionId: null },
                  data: { refundTransactionId: refund.id },
                }),
              ]);

              if (debitRes.count === 1 && creditRes.count === 1) {
                stats.ledgerEntriesLinked += 2;
              } else {
                // If a partial claim occurred, roll it back
                if (debitRes.count === 1 && creditRes.count === 0) {
                  await prisma.ledgerEntry.updateMany({
                    where: { id: pair.debitEntry.id, refundTransactionId: refund.id },
                    data: { refundTransactionId: null },
                  });
                } else if (creditRes.count === 1 && debitRes.count === 0) {
                  await prisma.ledgerEntry.updateMany({
                    where: { id: pair.creditEntry.id, refundTransactionId: refund.id },
                    data: { refundTransactionId: null },
                  });
                }
                quarantine('LEDGER_PAIR_CLAIM_FAILURE');
              }
            }
          }
        } else {
          // Non-succeeded refunds should not have linked reversal entries
          const linkedEntries = await prisma.ledgerEntry.findMany({
            where: { refundTransactionId: refund.id },
          });
          if (linkedEntries.length > 0) {
            quarantine('NON_TERMINAL_REFUND_LEDGER_LINK');
          }
        }
      } catch (err: unknown) {
        stats.errors++;
        logger.error({
          message: 'refund_obligation_backfill',
          outcome: 'FAILED',
          reason: 'REFUND_PROCESSING_FAILURE',
        });
      }
    }
  }
}
