import 'server-only';
import {
  BookingAirlineViewSchema,
  BookingAirportViewSchema,
  BookingDetailViewSchema,
  BookingListItemViewSchema,
  BookingSegmentViewSchema,
  DisruptionAlertViewSchema,
  type BookingAirlineView,
  type BookingAirportView,
  type BookingDetailView,
  type BookingItineraryView,
  type BookingListItemView,
  type BookingSegmentView,
  type DisruptionAlertView,
} from '@shared/types/booking-management.types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function firstArray(...values: unknown[]): unknown[] {
  return values.find(Array.isArray) ?? [];
}

export function formatMoneyAmount(value: unknown): string {
  if (typeof value === 'number') {
    return value.toFixed(2);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d{1,2})?$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = parseFloat(trimmed);
    if (!isNaN(parsed)) {
      return parsed.toFixed(2);
    }
  }
  return '0.00';
}

function mapAirline(raw: unknown): BookingAirlineView | undefined {
  if (!isRecord(raw)) return undefined;
  const airline = raw;
  const name = typeof airline.name === 'string' ? airline.name : '';
  const iataCode = typeof airline.iataCode === 'string' ? airline.iataCode : '';
  if (!name || !iataCode) return undefined;

  let logoUrl: string | undefined;
  if (typeof airline.logoUrl === 'string') {
    try {
      new URL(airline.logoUrl);
      logoUrl = airline.logoUrl;
    } catch {
      // invalid URL -> omit
    }
  }

  const result = { name, iataCode, ...(logoUrl ? { logoUrl } : {}) };
  return BookingAirlineViewSchema.safeParse(result).success ? result : undefined;
}

function mapAirport(raw: unknown): BookingAirportView | undefined {
  if (!isRecord(raw)) return undefined;
  const airport = raw;
  const iataCode = typeof airport.iataCode === 'string' ? airport.iataCode : '';
  const name = typeof airport.name === 'string' ? airport.name : '';
  const city = typeof airport.city === 'string' ? airport.city : '';
  if (!iataCode || !name || !city) return undefined;

  const terminal =
    typeof airport.terminal === 'string' && airport.terminal.length > 0
      ? airport.terminal
      : undefined;
  const gate =
    typeof airport.gate === 'string' && airport.gate.length > 0 ? airport.gate : undefined;

  const result = {
    iataCode,
    name,
    city,
    ...(terminal ? { terminal } : {}),
    ...(gate ? { gate } : {}),
  };
  return BookingAirportViewSchema.safeParse(result).success ? result : undefined;
}

export function mapSegment(raw: unknown): BookingSegmentView {
  if (!isRecord(raw)) {
    throw new Error('Invalid segment');
  }
  const seg = raw;

  const airline = mapAirline(seg.airline) ||
    mapAirline({
      name: seg.airlineName,
      iataCode: seg.marketingCarrierIata || seg.carrierCode || seg.operatingCarrier,
      logoUrl: seg.airlineLogoUrl,
    }) || { name: 'Unknown Airline', iataCode: 'XX' };

  const depAirport = mapAirport(seg.departureAirport) ||
    mapAirport({
      iataCode: seg.departureAirportIata || seg.departureAirport,
      name:
        seg.departureAirportName ||
        seg.departureAirportIata ||
        seg.departureAirport ||
        'Departure Airport',
      city: seg.departureCity || 'City',
      terminal: seg.departureTerminal,
    }) || { iataCode: 'DEP', name: 'Departure Airport', city: 'City' };

  const arrAirport = mapAirport(seg.arrivalAirport) ||
    mapAirport({
      iataCode: seg.arrivalAirportIata || seg.arrivalAirport,
      name:
        seg.arrivalAirportName || seg.arrivalAirportIata || seg.arrivalAirport || 'Arrival Airport',
      city: seg.arrivalCity || 'City',
      terminal: seg.arrivalTerminal,
    }) || { iataCode: 'ARR', name: 'Arrival Airport', city: 'City' };

  const departureAt =
    typeof seg.departureAt === 'string'
      ? seg.departureAt
      : typeof seg.departureTime === 'string'
        ? seg.departureTime
        : new Date().toISOString();

  const arrivalAt =
    typeof seg.arrivalAt === 'string'
      ? seg.arrivalAt
      : typeof seg.arrivalTime === 'string'
        ? seg.arrivalTime
        : new Date().toISOString();

  let durationStr = 'PT0M';
  if (typeof seg.duration === 'string') {
    durationStr = seg.duration;
  } else if (typeof seg.duration === 'number') {
    const hours = Math.floor(seg.duration / 60);
    const mins = seg.duration % 60;
    durationStr = `PT${hours > 0 ? `${hours}H` : ''}${mins > 0 ? `${mins}M` : '0M'}`;
  } else if (typeof seg.durationMinutes === 'number') {
    const hours = Math.floor(seg.durationMinutes / 60);
    const mins = seg.durationMinutes % 60;
    durationStr = `PT${hours > 0 ? `${hours}H` : ''}${mins > 0 ? `${mins}M` : '0M'}`;
  }

  const result: BookingSegmentView = {
    airline,
    flightNumber: String(seg.flightNumber ?? '000'),
    departureAirport: depAirport,
    arrivalAirport: arrAirport,
    departureAt,
    arrivalAt,
    duration: durationStr,
    ...(typeof seg.aircraftType === 'string' && seg.aircraftType.length > 0
      ? { aircraftType: seg.aircraftType }
      : {}),
    ...(typeof seg.sliceOrder === 'number' ? { sliceOrder: seg.sliceOrder } : {}),
    ...(typeof seg.segmentOrder === 'number' ? { segmentOrder: seg.segmentOrder } : {}),
    ...(typeof seg.globalOrder === 'number' ? { globalOrder: seg.globalOrder } : {}),
  };

  return BookingSegmentViewSchema.parse(result);
}

function mapDisruptionAlert(raw: unknown): DisruptionAlertView | undefined {
  if (!isRecord(raw)) return undefined;
  const d = raw;
  const status = typeof d.status === 'string' ? d.status : undefined;
  if (!status || status === 'NONE') return undefined;

  const result: DisruptionAlertView = {
    status,
    ...(typeof d.activeRevisionId === 'string' && d.activeRevisionId.length > 0
      ? { activeRevisionId: d.activeRevisionId }
      : d.activeRevisionId === null
        ? { activeRevisionId: null }
        : {}),
    isMaterial: Boolean(d.isMaterial),
    materialReasons: Array.isArray(d.materialReasons) ? d.materialReasons.map(String) : [],
    ...(isRecord(d.incrementalSummary)
      ? { incrementalSummary: d.incrementalSummary }
      : d.incrementalSummary === null
        ? { incrementalSummary: null }
        : {}),
    ...(isRecord(d.cumulativeSummary)
      ? { cumulativeSummary: d.cumulativeSummary }
      : d.cumulativeSummary === null
        ? { cumulativeSummary: null }
        : {}),
    stabilizationWarning: Boolean(d.stabilizationWarning),
    ...(d.resolvedReason !== undefined
      ? { resolvedReason: d.resolvedReason != null ? String(d.resolvedReason) : null }
      : {}),
    ...(d.resolvedAt !== undefined
      ? { resolvedAt: typeof d.resolvedAt === 'string' ? d.resolvedAt : null }
      : {}),
  };

  return DisruptionAlertViewSchema.safeParse(result).success ? result : undefined;
}

function mapSummary(item: Record<string, unknown>, itinerarySegments?: unknown) {
  const currentItin = record(item.currentItinerary);
  const flightSnap = record(item.flightSnapshot);
  const rawSegments = firstArray(itinerarySegments, currentItin.segments, flightSnap.segments);
  const segments = rawSegments
    .map((s) => {
      try {
        return mapSegment(s);
      } catch {
        return null;
      }
    })
    .filter((s): s is BookingSegmentView => s !== null);

  const firstSeg = segments[0];
  const lastSeg = segments[segments.length - 1];

  let airline = mapAirline(item.airline);
  if (!airline && firstSeg) {
    airline = firstSeg.airline;
  }

  let origin: { iataCode: string; city: string } | undefined;
  if (isRecord(item.origin)) {
    const o = item.origin;
    if (typeof o.iataCode === 'string' && typeof o.city === 'string') {
      origin = { iataCode: o.iataCode, city: o.city };
    }
  } else if (firstSeg) {
    origin = {
      iataCode: firstSeg.departureAirport.iataCode,
      city: firstSeg.departureAirport.city,
    };
  }

  let destination: { iataCode: string; city: string } | undefined;
  if (isRecord(item.destination)) {
    const d = item.destination;
    if (typeof d.iataCode === 'string' && typeof d.city === 'string') {
      destination = { iataCode: d.iataCode, city: d.city };
    }
  } else if (lastSeg) {
    destination = {
      iataCode: lastSeg.arrivalAirport.iataCode,
      city: lastSeg.arrivalAirport.city,
    };
  }

  const departureAt =
    typeof item.departureAt === 'string'
      ? item.departureAt
      : typeof currentItin.nextUnflownDepartureAt === 'string'
        ? currentItin.nextUnflownDepartureAt
        : (firstSeg?.departureAt ?? null);

  const arrivalAt =
    typeof item.arrivalAt === 'string'
      ? item.arrivalAt
      : typeof currentItin.finalArrivalAt === 'string'
        ? currentItin.finalArrivalAt
        : (lastSeg?.arrivalAt ?? null);

  const disruption = mapDisruptionAlert(item.disruption);

  const nestedPaymentStatus = record(item.payment).status;
  const rawPaymentStatus =
    typeof nestedPaymentStatus === 'string'
      ? nestedPaymentStatus
      : typeof item.paymentStatus === 'string'
        ? item.paymentStatus
        : undefined;
  const paymentStatus =
    rawPaymentStatus !== undefined
      ? rawPaymentStatus.trim().length > 0
        ? rawPaymentStatus.trim()
        : null
      : undefined;

  const rawPnr = item.pnrReference;
  const pnrReference =
    rawPnr !== undefined
      ? rawPnr != null && String(rawPnr).trim().length > 0
        ? String(rawPnr).trim()
        : null
      : undefined;

  const rawFailure = item.failureReason;
  const failureReason =
    rawFailure !== undefined
      ? rawFailure != null && String(rawFailure).trim().length > 0
        ? String(rawFailure).trim()
        : null
      : undefined;

  const result: BookingListItemView = {
    id: String(item.id ?? ''),
    status: String(item.status ?? ''),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(paymentStatus !== undefined ? { paymentStatus } : {}),
    ...(pnrReference !== undefined ? { pnrReference } : {}),
    totalAmount: formatMoneyAmount(item.totalAmount),
    currency: String(item.currency ?? 'USD'),
    ...(departureAt !== undefined ? { departureAt } : {}),
    ...(arrivalAt !== undefined ? { arrivalAt } : {}),
    ...(airline ? { airline } : {}),
    ...(origin ? { origin } : {}),
    ...(destination ? { destination } : {}),
    ...(disruption ? { disruption } : {}),
  };

  return { summary: result, segments, currentItin, flightSnap };
}

export function mapListItem(item: Record<string, unknown>): BookingListItemView {
  return BookingListItemViewSchema.parse(mapSummary(item).summary);
}

export function mapDetail(item: Record<string, unknown>): BookingDetailView {
  const rawItin = record(item.itinerary);
  const { summary, segments, currentItin, flightSnap } = mapSummary(item, rawItin.segments);
  const firstSeg = segments[0];
  const lastSeg = segments.at(-1);
  const intent = record(item.bookingIntent);
  const rawPassengers = firstArray(
    item.passengers,
    item.passengerSnapshot,
    record(item.passengerSnapshot).passengers,
    intent.passengers,
  );

  const passengers = rawPassengers.map((p) => {
    const rawP = record(p);
    const title = typeof rawP.title === 'string' && rawP.title.length > 0 ? rawP.title : undefined;
    return {
      type: typeof rawP.type === 'string' && rawP.type.length > 0 ? rawP.type : 'ADULT',
      ...(title ? { title } : {}),
      firstName: String(rawP.firstName ?? rawP.givenName ?? ''),
      lastName: String(rawP.lastName ?? rawP.familyName ?? ''),
    };
  });

  const activeRevisionId = record(item.disruption).activeRevisionId;
  const itinerary: BookingItineraryView = {
    source:
      rawItin.source === 'REVISION' || currentItin.source === 'REVISION' ? 'REVISION' : 'ORIGINAL',
    revisionId:
      typeof rawItin.revisionId === 'string'
        ? rawItin.revisionId
        : typeof currentItin.revisionId === 'string'
          ? currentItin.revisionId
          : typeof activeRevisionId === 'string'
            ? activeRevisionId
            : null,
    version: Math.max(
      1,
      typeof rawItin.version === 'number'
        ? rawItin.version
        : typeof currentItin.version === 'number'
          ? currentItin.version
          : 1,
    ),
    segments,
    nextUnflownDepartureAt:
      typeof rawItin.nextUnflownDepartureAt === 'string'
        ? rawItin.nextUnflownDepartureAt
        : typeof currentItin.nextUnflownDepartureAt === 'string'
          ? currentItin.nextUnflownDepartureAt
          : firstSeg?.departureAt || null,
    finalArrivalAt:
      typeof rawItin.finalArrivalAt === 'string'
        ? rawItin.finalArrivalAt
        : typeof currentItin.finalArrivalAt === 'string'
          ? currentItin.finalArrivalAt
          : lastSeg?.arrivalAt || null,
    ...(typeof rawItin.totalDuration === 'string'
      ? { totalDuration: rawItin.totalDuration }
      : typeof flightSnap.totalDuration === 'string'
        ? { totalDuration: flightSnap.totalDuration }
        : {}),
    ...(typeof rawItin.stops === 'number'
      ? { stops: rawItin.stops }
      : typeof flightSnap.stops === 'number'
        ? { stops: flightSnap.stops }
        : {}),
    ...(typeof rawItin.cabinClass === 'string'
      ? { cabinClass: rawItin.cabinClass }
      : typeof flightSnap.cabinClass === 'string'
        ? { cabinClass: flightSnap.cabinClass }
        : {}),
    ...(rawItin.fareClass !== undefined
      ? { fareClass: rawItin.fareClass != null ? String(rawItin.fareClass) : null }
      : flightSnap.fareClass !== undefined
        ? { fareClass: flightSnap.fareClass != null ? String(flightSnap.fareClass) : null }
        : {}),
    ...(rawItin.baggageAllowance !== undefined
      ? {
          baggageAllowance:
            rawItin.baggageAllowance != null ? String(rawItin.baggageAllowance) : null,
        }
      : flightSnap.baggageAllowance !== undefined
        ? {
            baggageAllowance:
              flightSnap.baggageAllowance != null ? String(flightSnap.baggageAllowance) : null,
          }
        : {}),
  };

  let ancillarySummary: BookingDetailView['ancillarySummary'];
  const rawAncillary = item.ancillarySummary;
  if (isRecord(rawAncillary)) {
    const rawSeats = Array.isArray(rawAncillary.seats) ? rawAncillary.seats : [];
    const rawBaggage = Array.isArray(rawAncillary.baggage) ? rawAncillary.baggage : [];
    if (rawSeats.length > 0 || rawBaggage.length > 0) {
      ancillarySummary = {
        seats: rawSeats.map((s) => {
          const seat = record(s);
          return {
            passengerName: String(seat.passengerName ?? ''),
            seatDesignator: String(seat.seatDesignator ?? ''),
            amount: formatMoneyAmount(seat.amount),
            currency: String(seat.currency ?? 'USD'),
          };
        }),
        baggage: rawBaggage.map((b) => {
          const bag = record(b);
          return {
            passengerName: String(bag.passengerName ?? ''),
            type: String(bag.type ?? ''),
            quantity: typeof bag.quantity === 'number' && bag.quantity >= 1 ? bag.quantity : 1,
            amount: formatMoneyAmount(bag.amount),
            currency: String(bag.currency ?? 'USD'),
          };
        }),
      };
    }
  }

  let cancellation: BookingDetailView['cancellation'];
  if (isRecord(item.cancellation)) {
    const c = item.cancellation;
    cancellation = {
      deadline: typeof c.deadline === 'string' ? c.deadline : null,
      refundable: c.refundable != null ? Boolean(c.refundable) : null,
      airlineRefundAmount: c.airlineRefundAmount != null ? String(c.airlineRefundAmount) : null,
      customerRefundAmount: c.customerRefundAmount != null ? String(c.customerRefundAmount) : null,
    };
  } else if (
    item.cancellationDeadline !== undefined ||
    item.cancellationRefundable !== undefined ||
    item.airlineRefundAmount !== undefined ||
    item.customerRefundAmount !== undefined
  ) {
    cancellation = {
      deadline: typeof item.cancellationDeadline === 'string' ? item.cancellationDeadline : null,
      refundable: item.cancellationRefundable != null ? Boolean(item.cancellationRefundable) : null,
      airlineRefundAmount:
        item.airlineRefundAmount != null ? String(item.airlineRefundAmount) : null,
      customerRefundAmount:
        item.customerRefundAmount != null ? String(item.customerRefundAmount) : null,
    };
  }

  const rawOfferId =
    typeof intent.offerId === 'string'
      ? intent.offerId
      : typeof item.offerId === 'string'
        ? item.offerId
        : undefined;
  const offerId =
    rawOfferId !== undefined
      ? rawOfferId.trim().length > 0
        ? rawOfferId.trim()
        : null
      : undefined;

  const result: BookingDetailView = {
    ...summary,
    ...(offerId !== undefined ? { offerId } : {}),
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
    itinerary,
    passengers,
    ...(ancillarySummary ? { ancillarySummary } : {}),
    ...(cancellation ? { cancellation } : {}),
  };

  return BookingDetailViewSchema.parse(result);
}
