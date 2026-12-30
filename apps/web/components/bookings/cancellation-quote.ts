import type { BookingDetailView } from '@shared/types/booking-management.types';

type QuoteBooking = Pick<
  BookingDetailView,
  'status' | 'paymentStatus' | 'pnrReference' | 'departureAt' | 'cancellation'
>;

export function canRequestCancellationQuote(booking: QuoteBooking, now = Date.now()): boolean {
  if (booking.status !== 'CONFIRMED') return false;
  const policy = booking.cancellation;
  if (policy?.deadline != null) return Date.parse(policy.deadline) > now;

  // Newly confirmed bookings default to refundable=false until the supplier
  // quotes them. Only offer a quote lookup, never infer a refund entitlement.
  return (
    booking.paymentStatus === 'SUCCEEDED' &&
    Boolean(booking.pnrReference?.trim()) &&
    Boolean(booking.departureAt && Date.parse(booking.departureAt) > now) &&
    policy?.airlineRefundAmount == null &&
    policy?.customerRefundAmount == null
  );
}
