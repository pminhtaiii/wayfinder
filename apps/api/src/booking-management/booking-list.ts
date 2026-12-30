import { BookingStatus } from '@prisma/client';
import type { PrismaService } from '@/prisma/prisma.service';
import type { BookingTab } from './dto';
import { airportZones, resolveTimes } from './airport-time';

export async function bookingsForTab(
  prisma: PrismaService,
  userId: string,
  tab: BookingTab,
  now: Date,
) {
  const activeStatuses: BookingStatus[] = [
    BookingStatus.PROCESSING,
    BookingStatus.CONFIRMED,
    BookingStatus.CANCELLATION_PENDING,
    BookingStatus.CANCELLED_PENDING_REFUND,
    BookingStatus.FAILED,
  ];
  const pastTerminalStatuses: BookingStatus[] = [
    BookingStatus.COMPLETED,
    BookingStatus.CANCELLED_AND_REFUNDED,
    BookingStatus.CANCELLED_NO_REFUND,
  ];

  // Stored departures may be airport wall times interpreted as UTC. Resolve
  // them before choosing the tab so neither side loses a boundary flight.
  const statuses = tab === 'past' ? [...pastTerminalStatuses, ...activeStatuses] : activeStatuses;
  const bookings = await prisma.booking.findMany({
    where: { userId, status: { in: statuses } },
    include: {
      payment: { select: { id: true, status: true, stripePaymentIntentId: true } },
      bookingIntent: { select: { id: true, supplierOfferId: true } },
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

  const zones = await airportZones(
    prisma,
    bookings.map((b) => b.flightSnapshot),
  );
  return bookings.flatMap((booking) => {
    const { departureAt, flightSnapshot } = resolveTimes(
      zones,
      booking.flightSnapshot,
      booking.departureAt,
    );
    const past =
      pastTerminalStatuses.includes(booking.status) || (departureAt !== null && departureAt <= now);
    return past === (tab === 'past') ? [{ ...booking, departureAt, flightSnapshot }] : [];
  });
}
