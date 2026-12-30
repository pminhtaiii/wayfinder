import type { BookingDetailView } from '@shared/types/booking-management.types';

export const currencyFormatter = (amount: string, currency: string): string =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(Number(amount));

export function BookingPurchaseSummary({ booking }: { booking: BookingDetailView }) {
  return (
    <>
      {booking.ancillarySummary &&
        (booking.ancillarySummary.seats?.length > 0 ||
          booking.ancillarySummary.baggage?.length > 0) && (
          <div className="border-t border-card-border pt-4">
            <h3 className="font-semibold text-text-primary">Extras Purchased</h3>
            <div className="mt-2 space-y-3 text-sm text-text-secondary">
              {booking.ancillarySummary.seats && booking.ancillarySummary.seats.length > 0 && (
                <div>
                  <h4 className="font-medium text-text-primary text-xs uppercase tracking-wider mb-1">
                    Seats
                  </h4>
                  <ul className="list-disc list-inside space-y-1 pl-1">
                    {booking.ancillarySummary.seats.map((seat, idx) => (
                      <li key={`seat-${idx}`}>
                        {seat.passengerName || 'Passenger'}: Seat {seat.seatDesignator} (
                        {currencyFormatter(seat.amount, seat.currency)})
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {booking.ancillarySummary.baggage && booking.ancillarySummary.baggage.length > 0 && (
                <div>
                  <h4 className="font-medium text-text-primary text-xs uppercase tracking-wider mb-1">
                    Baggage
                  </h4>
                  <ul className="list-disc list-inside space-y-1 pl-1">
                    {booking.ancillarySummary.baggage.map((bag, idx) => (
                      <li key={`bag-${idx}`}>
                        {bag.passengerName || 'Passenger'}: {bag.quantity}x {bag.type} (
                        {currencyFormatter(
                          (Number(bag.amount) * bag.quantity).toString(),
                          bag.currency,
                        )}
                        )
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        )}

      <div className="border-t border-card-border pt-4">
        <h3 className="font-semibold text-text-primary">Payment summary</h3>
        <p className="mt-1 text-sm text-text-secondary">
          Total paid: {currencyFormatter(booking.totalAmount, booking.currency)}
        </p>
      </div>
    </>
  );
}
