import { PrismaClient, BookingStatus, LedgerEntryType, Prisma } from '@prisma/client';

export type BackfillStats = {
  processedBookings: number;
  obligationsCreated: number;
  obligationsUpdated: number;
  refundsLinked: number;
  ledgerEntriesLinked: number;
  quarantined: number;
  mismatches: number;
  errors: number;
};

export type BackfillTelemetry = {
  message: 'refund_obligation_backfill';
  outcome: 'STARTED' | 'QUARANTINED' | 'COMPLETED' | 'FAILED';
  reason?: string;
  processedBookings?: number;
  obligationsCreated?: number;
  obligationsUpdated?: number;
  refundsLinked?: number;
  ledgerEntriesLinked?: number;
  quarantined?: number;
  mismatches?: number;
  errors?: number;
};

export type BackfillLogger = {
  log: (event: BackfillTelemetry) => void;
  warn: (event: BackfillTelemetry) => void;
  error: (event: BackfillTelemetry) => void;
};

export type BackfillOptions = {
  prisma?: PrismaClient;
  chunkSize?: number;
  logger?: BackfillLogger;
};

export type BookingWithRelations = Prisma.BookingGetPayload<{
  include: {
    cancellationRefundObligation: true;
    payment: true;
  };
}>;

export type RefundWithRelations = Prisma.RefundGetPayload<{
  include: {
    payment: true;
    cancellationRefundObligation: true;
    ledgerEntries: true;
  };
}>;

/**
 * The pre-contract schema stored the cancellation-to-booking association on
 * `refunds.bookingId`. The contracted Prisma client intentionally no longer
 * exposes that column or the inverse Booking relation. This narrow projection
 * keeps the one-off backfill runnable before the destructive migration without
 * reintroducing either legacy field to the application schema.
 */
type LegacyRefundCompatibilityRow = {
  id: string;
  bookingId: string | null;
  paymentId: string;
  currency: string;
  cancellationRefundObligationId: string | null;
};

type LegacyRefundBookingRow = Pick<LegacyRefundCompatibilityRow, 'bookingId'>;

type LegacyRefundBookingIdColumnGuardRow = {
  hasBookingId: boolean;
};

export class LegacyRefundBookingIdColumnMissingError extends Error {
  constructor() {
    super(
      'Cancellation refund obligation backfill requires the pre-contract refunds.bookingId column. Run it before the refund obligation contract migration.',
    );
    this.name = 'LegacyRefundBookingIdColumnMissingError';
  }
}

export async function assertLegacyRefundBookingIdColumn(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<LegacyRefundBookingIdColumnGuardRow[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'refunds'
        AND column_name = 'bookingId'
    ) AS "hasBookingId"
  `);

  if (rows[0]?.hasBookingId !== true) {
    throw new LegacyRefundBookingIdColumnMissingError();
  }
}

export async function findLegacyRefundsForBooking(
  prisma: PrismaClient,
  bookingId: string,
): Promise<LegacyRefundCompatibilityRow[]> {
  return prisma.$queryRaw<LegacyRefundCompatibilityRow[]>(Prisma.sql`
    SELECT "id", "bookingId", "paymentId", "currency", "cancellationRefundObligationId"
    FROM "refunds"
    WHERE "bookingId" = ${bookingId}
    ORDER BY "createdAt" ASC, "id" ASC
  `);
}

export async function findLegacyBookingIdForRefund(
  prisma: PrismaClient,
  refundId: string,
): Promise<string | null> {
  const rows = await prisma.$queryRaw<LegacyRefundBookingRow[]>(Prisma.sql`
    SELECT "bookingId"
    FROM "refunds"
    WHERE "id" = ${refundId}
    LIMIT 1
  `);

  return rows[0]?.bookingId ?? null;
}

export const ACCOUNT_PLATFORM_REVENUE = 'PLATFORM_REVENUE';
export const ACCOUNT_CUSTOMER_RECEIVABLE = 'CUSTOMER_RECEIVABLE';

export type QuarantineReason =
  | 'AMBIGUOUS_LEGACY_REFUND'
  | 'MISSING_PAYMENT'
  | 'BOOKING_PAYMENT_MISMATCH'
  | 'LEGACY_REFUND_PAYMENT_MISMATCH'
  | 'BOOKING_PAYMENT_CURRENCY_MISMATCH'
  | 'LEGACY_REFUND_CURRENCY_MISMATCH'
  | 'INVALID_OBLIGATION_AMOUNT'
  | 'OBLIGATION_EXCEEDS_PAYMENT'
  | 'PAYMENT_OVER_REFUND'
  | 'REFUND_OBLIGATION_MISMATCH'
  | 'OBLIGATION_OVER_REFUND'
  | 'REFUND_EXCEEDS_OBLIGATION'
  | 'REFUND_BOOKING_MISMATCH'
  | 'LEDGER_INVARIANT_FAILURE'
  | 'MISSING_LEDGER_PAIR'
  | 'AMBIGUOUS_LEDGER_PAIR'
  | 'LEDGER_PAIR_CLAIM_FAILURE'
  | 'NON_TERMINAL_REFUND_LEDGER_LINK';

// Each quarantine represents a data-quality or financial-invariant violation
// from the rollout runbook. Processing failures are counted separately in
// `errors`, never as mismatches.
export const DATA_QUALITY_OR_INVARIANT_QUARANTINE_REASONS = new Set<QuarantineReason>([
  'AMBIGUOUS_LEGACY_REFUND',
  'MISSING_PAYMENT',
  'BOOKING_PAYMENT_MISMATCH',
  'LEGACY_REFUND_PAYMENT_MISMATCH',
  'BOOKING_PAYMENT_CURRENCY_MISMATCH',
  'LEGACY_REFUND_CURRENCY_MISMATCH',
  'INVALID_OBLIGATION_AMOUNT',
  'OBLIGATION_EXCEEDS_PAYMENT',
  'PAYMENT_OVER_REFUND',
  'REFUND_OBLIGATION_MISMATCH',
  'OBLIGATION_OVER_REFUND',
  'REFUND_EXCEEDS_OBLIGATION',
  'REFUND_BOOKING_MISMATCH',
  'LEDGER_INVARIANT_FAILURE',
  'MISSING_LEDGER_PAIR',
  'AMBIGUOUS_LEDGER_PAIR',
  'LEDGER_PAIR_CLAIM_FAILURE',
  'NON_TERMINAL_REFUND_LEDGER_LINK',
]);

export function toMinorUnits(
  amount: Prisma.Decimal | number | string | null | undefined,
): number | null {
  if (amount === null || amount === undefined) {
    return null;
  }
  const numeric = Number(amount);
  if (isNaN(numeric)) {
    return null;
  }
  return Math.round(numeric * 100);
}

export function deriveObligationAmounts(booking: {
  status: BookingStatus;
  totalAmount: Prisma.Decimal | number | string;
  customerRefundAmount?: Prisma.Decimal | number | string | null;
  airlineRefundAmount?: Prisma.Decimal | number | string | null;
}): { totalAmount: number | null; airlineRefundAmount: number | null } {
  if (booking.status === BookingStatus.CANCELLED_NO_REFUND) {
    return {
      totalAmount: 0,
      airlineRefundAmount: 0,
    };
  }

  const totalAmount =
    booking.customerRefundAmount !== null && booking.customerRefundAmount !== undefined
      ? toMinorUnits(booking.customerRefundAmount)
      : toMinorUnits(booking.totalAmount);

  const airlineRefundAmount =
    booking.airlineRefundAmount !== null && booking.airlineRefundAmount !== undefined
      ? toMinorUnits(booking.airlineRefundAmount)
      : totalAmount;

  return { totalAmount, airlineRefundAmount };
}

export type LedgerValidationResult = {
  isValid: boolean;
  debitEntry?: Prisma.LedgerEntryGetPayload<{}>;
  creditEntry?: Prisma.LedgerEntryGetPayload<{}>;
};

export function validateLedgerPair(
  entries: Prisma.LedgerEntryGetPayload<{}>[],
  expectedAmount: number,
  expectedCurrency: string,
): LedgerValidationResult {
  const debits = entries.filter(
    (e) => e.entryType === LedgerEntryType.DEBIT && e.accountId === ACCOUNT_PLATFORM_REVENUE,
  );
  const credits = entries.filter(
    (e) => e.entryType === LedgerEntryType.CREDIT && e.accountId === ACCOUNT_CUSTOMER_RECEIVABLE,
  );

  if (debits.length !== 1 || credits.length !== 1) {
    return { isValid: false };
  }

  const debit = debits[0];
  const credit = credits[0];
  const normalizedCurrency = expectedCurrency.toUpperCase();

  const isBalanced =
    debit.amount === expectedAmount &&
    credit.amount === expectedAmount &&
    debit.amount === credit.amount &&
    debit.currency.toUpperCase() === normalizedCurrency &&
    credit.currency.toUpperCase() === normalizedCurrency;

  return {
    isValid: isBalanced,
    debitEntry: debit,
    creditEntry: credit,
  };
}
