import type { FlightSegmentSnapshot, FlightSnapshot } from '@shared/booking-types';
import type {
  FlightStoredOfferFacts,
  NeutralStoredOfferMetadata,
  StoredOfferExpiryPolicy,
} from './flight-search.port';
import { complementStoredOfferPayload } from './stored-offer-payload.helper';
import { getTravelFacts, isUnknownRecord, isValidIsoDateTime } from './travel-facts';

function stringField(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyStringField(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = stringField(record, key);
  return value ? value : undefined;
}

// A stored snapshot accepts a duration prefix. Live validation requires the entire value.

function durationToMinutes(duration: string): number {
  const matches = duration.match(/P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?/);
  if (!matches) return 0;
  const days = parseInt(matches[1] || '0', 10);
  const hours = parseInt(matches[2] || '0', 10);
  const minutes = parseInt(matches[3] || '0', 10);
  return days * 24 * 60 + hours * 60 + minutes;
}

function minutesToDuration(totalMinutes: number): string {
  if (totalMinutes <= 0) return 'PT0H';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  let result = 'PT';
  if (hours > 0) result += `${hours}H`;
  if (minutes > 0) result += `${minutes}M`;
  return result;
}

function storedSnapshotSegment(
  segment: Record<string, unknown>,
  sliceOrder: number,
  segmentOrder: number,
  globalOrder: number,
): FlightSegmentSnapshot {
  const operatingCarrier = isUnknownRecord(segment.operating_carrier)
    ? segment.operating_carrier
    : isUnknownRecord(segment.operatingCarrier)
      ? segment.operatingCarrier
      : null;
  const marketingCarrier = isUnknownRecord(segment.marketing_carrier)
    ? segment.marketing_carrier
    : isUnknownRecord(segment.marketingCarrier)
      ? segment.marketingCarrier
      : null;
  const airline = isUnknownRecord(segment.airline) ? segment.airline : null;
  const origin = isUnknownRecord(segment.origin) ? segment.origin : null;
  const destination = isUnknownRecord(segment.destination)
    ? segment.destination
    : null;
  const originCity = isUnknownRecord(origin?.city) ? origin.city : null;
  const destinationCity = isUnknownRecord(destination?.city)
    ? destination.city
    : null;
  const aircraft = isUnknownRecord(segment.aircraft) ? segment.aircraft : null;

  return {
    airline: {
      name:
        nonEmptyStringField(operatingCarrier, 'name') ??
        nonEmptyStringField(marketingCarrier, 'name') ??
        nonEmptyStringField(airline, 'name') ??
        'Unknown',
      iataCode:
        nonEmptyStringField(operatingCarrier, 'iata_code') ??
        nonEmptyStringField(operatingCarrier, 'iataCode') ??
        nonEmptyStringField(marketingCarrier, 'iata_code') ??
        nonEmptyStringField(marketingCarrier, 'iataCode') ??
        nonEmptyStringField(airline, 'iata_code') ??
        nonEmptyStringField(airline, 'iataCode') ??
        'XX',
    },
    flightNumber:
      nonEmptyStringField(segment, 'marketing_carrier_flight_number') ??
      nonEmptyStringField(segment, 'marketingCarrierFlightNumber') ??
      nonEmptyStringField(segment, 'flight_number') ??
      nonEmptyStringField(segment, 'flightNumber') ??
      '0000',
    departureAirport: {
      iataCode:
        nonEmptyStringField(origin, 'iata_code') ??
        nonEmptyStringField(origin, 'iataCode') ??
        '',
      name: nonEmptyStringField(origin, 'name') ?? '',
      city:
        nonEmptyStringField(origin, 'city_name') ??
        nonEmptyStringField(origin, 'cityName') ??
        nonEmptyStringField(originCity, 'name') ??
        nonEmptyStringField(origin, 'city') ??
        nonEmptyStringField(origin, 'name') ??
        '',
      terminal:
        stringField(segment, 'origin_terminal') ??
        stringField(segment, 'originTerminal'),
    },
    arrivalAirport: {
      iataCode:
        nonEmptyStringField(destination, 'iata_code') ??
        nonEmptyStringField(destination, 'iataCode') ??
        '',
      name: nonEmptyStringField(destination, 'name') ?? '',
      city:
        nonEmptyStringField(destination, 'city_name') ??
        nonEmptyStringField(destination, 'cityName') ??
        nonEmptyStringField(destinationCity, 'name') ??
        nonEmptyStringField(destination, 'city') ??
        nonEmptyStringField(destination, 'name') ??
        '',
      terminal:
        stringField(segment, 'destination_terminal') ??
        stringField(segment, 'destinationTerminal'),
    },
    departureAt:
      stringField(segment, 'departing_at') ??
      stringField(segment, 'departureAt') ??
      '',
    arrivalAt:
      stringField(segment, 'arriving_at') ??
      stringField(segment, 'arrivalAt') ??
      '',
    duration: stringField(segment, 'duration') ?? '',
    aircraftType:
      nonEmptyStringField(aircraft, 'name') ??
      nonEmptyStringField(segment, 'aircraftType'),
    supplierSegmentId:
      nonEmptyStringField(segment, 'id') ??
      nonEmptyStringField(segment, 'supplierSegmentId') ??
      nonEmptyStringField(segment, 'duffelSegmentId'),
    sliceOrder,
    segmentOrder,
    globalOrder,
  };
}

export function normalizeStoredFlightSnapshot(rawOffer: unknown): FlightSnapshot | null {
  if (!isUnknownRecord(rawOffer) || !Array.isArray(rawOffer.slices) || rawOffer.slices.length === 0) {
    return null;
  }

  let totalDuration =
    typeof rawOffer.total_duration === 'string'
      ? rawOffer.total_duration
      : typeof rawOffer.totalDuration === 'string'
        ? rawOffer.totalDuration
        : 'PT0H';
  let totalMinutes = 0;
  let stops = 0;
  let cabinClass =
    typeof rawOffer.cabinClass === 'string'
      ? rawOffer.cabinClass
      : typeof rawOffer.cabin_class === 'string'
        ? rawOffer.cabin_class
        : 'economy';
  const segments: FlightSegmentSnapshot[] = [];
  let globalOrder = 0;

  for (let sliceOrder = 0; sliceOrder < rawOffer.slices.length; sliceOrder++) {
    const sliceValue: unknown = rawOffer.slices[sliceOrder];
    if (!isUnknownRecord(sliceValue)) continue;
    const slice = sliceValue;

    if (typeof slice.duration === 'string') {
      totalMinutes += durationToMinutes(slice.duration);
    }
    if (!Array.isArray(slice.segments)) continue;

    stops += Math.max(0, slice.segments.length - 1);
    for (let segmentOrder = 0; segmentOrder < slice.segments.length; segmentOrder++) {
      const segmentValue: unknown = slice.segments[segmentOrder];
      if (!isUnknownRecord(segmentValue)) continue;
      const segment = segmentValue;
      const passengers = Array.isArray(segment.passengers) ? segment.passengers : null;
      const firstPassenger =
        passengers && passengers.length > 0 && isUnknownRecord(passengers[0])
          ? passengers[0]
          : null;

      const passengerCabin =
        nonEmptyStringField(firstPassenger, 'cabin_class') ??
        nonEmptyStringField(firstPassenger, 'cabinClass');
      const segmentCabin =
        nonEmptyStringField(segment, 'cabin_class') ??
        nonEmptyStringField(segment, 'cabinClass');
      if (passengerCabin) {
        cabinClass = passengerCabin;
      } else if (segmentCabin) {
        cabinClass = segmentCabin;
      }

      segments.push(
        storedSnapshotSegment(segment, sliceOrder, segmentOrder, globalOrder++),
      );
    }
  }

  if (totalMinutes > 0 && totalDuration === 'PT0H') {
    totalDuration = minutesToDuration(totalMinutes);
  }

  return {
    segments,
    totalDuration,
    stops,
    cabinClass,
  };
}

export function normalizeStoredOfferFacts(
  rawOffer: unknown,
  expiryPolicy: StoredOfferExpiryPolicy = 'legacy-aliases',
): FlightStoredOfferFacts {
  const candidate = isUnknownRecord(rawOffer) ? rawOffer : null;
  const expiryValue =
    candidate?.expires_at ??
    (expiryPolicy === 'legacy-aliases' ? candidate?.expiresAt : undefined);
  const offerExpiresAt =
    typeof expiryValue === 'string' && isValidIsoDateTime(expiryValue)
      ? expiryValue
      : null;

  return {
    ...getTravelFacts(rawOffer),
    offerExpiresAt,
  };
}

export function prepareStoredOffer(
  rawOffer: unknown,
  metadata?: NeutralStoredOfferMetadata,
): {
  candidate: Record<string, unknown>;
  normalizedSlices: Record<string, unknown>[];
  expiresAt: string | null;
  passengersWereProvided: boolean;
} | null {
  if (!isUnknownRecord(rawOffer)) {
    return null;
  }

  const passengersWereProvided =
    Array.isArray(rawOffer.passengers) && rawOffer.passengers.length > 0;
  const completedOffer = complementStoredOfferPayload(
    rawOffer,
    metadata
      ? {
          supplierOfferId: metadata.supplierOfferId,
          price: metadata.totalAmount ?? metadata.price,
          currency: metadata.currency,
          departureDate: metadata.departureDate,
          adults: metadata.adults,
          children: metadata.children,
          infants: metadata.infants,
        }
      : null,
  );
  if (!isUnknownRecord(completedOffer)) return null;

  const candidate = completedOffer;

  // 1. Check id is non-empty string
  if (typeof candidate.id !== 'string' || candidate.id.trim() === '') {
    return null;
  }

  // 2. Check total_amount is string and valid positive number
  if (typeof candidate.total_amount !== 'string' || candidate.total_amount.trim() === '') {
    return null;
  }
  const numAmount = Number(candidate.total_amount);
  if (Number.isNaN(numAmount) || !Number.isFinite(numAmount) || numAmount <= 0) {
    return null;
  }

  // 3. Check total_currency is non-empty string
  if (
    typeof candidate.total_currency !== 'string' ||
    candidate.total_currency.trim() === ''
  ) {
    return null;
  }

  // 4. Check slices is non-empty array
  if (!Array.isArray(candidate.slices) || candidate.slices.length === 0) {
    return null;
  }

  const normalizedSlices: Record<string, unknown>[] = [];

  // 5. Each slice must have non-empty segments array with valid origins/destinations/timestamps
  for (const slice of candidate.slices) {
    if (!isUnknownRecord(slice)) return null;
    if (!Array.isArray(slice.segments) || slice.segments.length === 0) {
      return null;
    }
    const normalizedSegments: Record<string, unknown>[] = [];
    for (const seg of slice.segments) {
      if (!isUnknownRecord(seg)) return null;

      const origin = storedAirport(seg.origin);
      const destination = storedAirport(seg.destination);
      if (!origin || !destination) return null;

      // Departing_at and arriving_at valid ISO timestamps. Legacy arrival aliases stay local
      // to this supplier-boundary normalizer.
      const arrivalRaw = seg.arriving_at ?? seg.arrivalDate ?? seg.arrivingAt;
      if (
        typeof seg.departing_at !== 'string' ||
        !isValidIsoDateTime(seg.departing_at)
      ) {
        return null;
      }
      if (
        typeof arrivalRaw !== 'string' ||
        !isValidIsoDateTime(arrivalRaw)
      ) {
        return null;
      }
      normalizedSegments.push({
        ...seg,
        arriving_at: arrivalRaw,
        origin,
        destination,
      });
    }
    normalizedSlices.push({ ...slice, segments: normalizedSegments });
  }

  if (!Array.isArray(candidate.passengers) || candidate.passengers.length === 0) {
    return null;
  }
  const passengerIdSet = new Set<string>();
  for (const p of candidate.passengers) {
    if (!isUnknownRecord(p)) return null;
    if (typeof p.id !== 'string' || p.id.trim() === '') {
      return null;
    }
    const pId = p.id.trim();
    if (passengerIdSet.has(pId)) {
      return null;
    }
    passengerIdSet.add(pId);

    if (typeof p.type !== 'string' || p.type.trim() === '') {
      return null;
    }
    const typeLower = p.type.trim().toLowerCase();
    if (
      typeLower !== 'adult' &&
      typeLower !== 'child' &&
      typeLower !== 'infant'
    ) {
      return null;
    }
  }

  const expiryValue = candidate.expires_at ?? candidate.expiresAt;
  const expiresAt =
    typeof expiryValue === 'string' && isValidIsoDateTime(expiryValue) ? expiryValue : null;
  return { candidate, normalizedSlices, expiresAt, passengersWereProvided };
}

function storedAirport(value: unknown): Record<string, unknown> | null {
  if (!isUnknownRecord(value) || typeof value.iata_code !== 'string') return null;
  const code = value.iata_code.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? { ...value, iata_code: code } : null;
}
