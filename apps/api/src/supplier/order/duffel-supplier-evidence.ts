import {
  PassengerEnrichmentInput,
  PersistedOrderEvidence,
  PersistedOrderCarrier,
  PersistedOrderLocation,
  PersistedOrderPassenger,
  PersistedOrderSegment,
  PersistedOrderSegmentPassenger,
  PersistedOrderSlice,
} from '@/payment-fulfillment/ports';
import { asRecord, readString, readNullableString } from './duffel-supplier-values';

export function redactDuffelOrder(duffelOrder: unknown): PersistedOrderEvidence {
  const order = asRecord(duffelOrder);
  if (!order) {
    return { id: '' };
  }

  const evidence: PersistedOrderEvidence = {
    id: readString(order, 'id') ?? '',
  };
  const bookingReference =
    readString(order, 'booking_reference') ?? readString(order, 'bookingReference');

  if (bookingReference !== undefined) {
    evidence.bookingReference = bookingReference;
    // Keep the legacy key for recovery code and existing payment events.
    evidence.booking_reference = bookingReference;
  }

  if (Array.isArray(order.slices)) {
    evidence.slices = order.slices
      .map((slice: unknown): PersistedOrderSlice | undefined => toPersistedSlice(slice))
      .filter(
        (slice: PersistedOrderSlice | undefined): slice is PersistedOrderSlice =>
          slice !== undefined,
      );
  }

  if (Array.isArray(order.passengers)) {
    evidence.passengers = order.passengers
      .map((passenger: unknown): PersistedOrderPassenger | undefined =>
        toPersistedPassenger(passenger),
      )
      .filter(
        (passenger: PersistedOrderPassenger | undefined): passenger is PersistedOrderPassenger =>
          passenger !== undefined,
      );
  }

  return evidence;
}

export function enrichRedactedDuffelOrder(
  duffelOrder: unknown,
  passengerEnrichment: PassengerEnrichmentInput[],
  contactEmail: string,
): unknown {
  const cloned = redactDuffelOrder(duffelOrder);

  if (Array.isArray(cloned.passengers)) {
    cloned.passengers = cloned.passengers.map(
      (passenger: PersistedOrderPassenger, index: number): PersistedOrderPassenger => {
        const p: PersistedOrderPassenger = { ...passenger };
        const matched =
          passengerEnrichment.find((pe: PassengerEnrichmentInput): boolean => pe.id === p.id) ??
          passengerEnrichment[index];

        if (matched) {
          const enrichment = asRecord(matched) ?? {};
          const given =
            readString(enrichment, 'givenName') ||
            readString(enrichment, 'given_name') ||
            matched.firstName;
          if (typeof given === 'string') {
            p.given_name = given;
          }

          const family =
            readString(enrichment, 'familyName') ||
            readString(enrichment, 'family_name') ||
            matched.lastName;
          if (typeof family === 'string') {
            p.family_name = family;
          }

          const dob = readString(enrichment, 'born_on') || enrichment.bornOn || matched.dateOfBirth;
          if (dob instanceof Date) {
            p.born_on = dob.toISOString().split('T')[0];
          } else if (typeof dob === 'string') {
            p.born_on = dob.split('T')[0];
          }

          if (matched.title) {
            p.title = matched.title;
          }

          if (matched.email) {
            p.email = matched.email;
          }

          const phone = matched.phoneNumber || readString(enrichment, 'phone_number');
          if (typeof phone === 'string') {
            p.phone_number = phone;
          }
        }

        if (index === 0 && contactEmail && (!p.email || p.email === 'REDACTED')) {
          p.email = contactEmail;
        }

        return p;
      },
    );
  }

  return cloned;
}

export function toPersistedSlice(value: unknown): PersistedOrderSlice | undefined {
  const source = asRecord(value);
  if (!source) return undefined;

  const slice: PersistedOrderSlice = {};
  const duration = readString(source, 'duration');
  if (duration !== undefined) slice.duration = duration;

  if (Array.isArray(source.segments)) {
    slice.segments = source.segments
      .map((segment: unknown): PersistedOrderSegment | undefined => toPersistedSegment(segment))
      .filter(
        (segment: PersistedOrderSegment | undefined): segment is PersistedOrderSegment =>
          segment !== undefined,
      );
  }

  return slice;
}

export function toPersistedSegment(value: unknown): PersistedOrderSegment | undefined {
  const source = asRecord(value);
  if (!source) return undefined;

  const segment: PersistedOrderSegment = {};
  const stringFields: Array<
    keyof Pick<
      PersistedOrderSegment,
      'id' | 'duration' | 'departing_at' | 'arriving_at' | 'marketing_carrier_flight_number'
    >
  > = ['id', 'duration', 'departing_at', 'arriving_at', 'marketing_carrier_flight_number'];
  for (const field of stringFields) {
    const valueAtField = readString(source, field);
    if (valueAtField !== undefined) segment[field] = valueAtField;
  }

  const nullableStringFields: Array<
    keyof Pick<PersistedOrderSegment, 'origin_terminal' | 'destination_terminal'>
  > = ['origin_terminal', 'destination_terminal'];
  for (const field of nullableStringFields) {
    const valueAtField = readNullableString(source, field);
    if (valueAtField !== undefined) segment[field] = valueAtField;
  }

  const origin = toPersistedLocation(source.origin);
  if (origin) segment.origin = origin;
  const destination = toPersistedLocation(source.destination);
  if (destination) segment.destination = destination;

  const operatingCarrier = toPersistedCarrier(source.operating_carrier);
  if (operatingCarrier) segment.operating_carrier = operatingCarrier;
  const marketingCarrier = toPersistedCarrier(source.marketing_carrier);
  if (marketingCarrier) segment.marketing_carrier = marketingCarrier;

  const aircraft = asRecord(source.aircraft);
  const aircraftName = aircraft ? readString(aircraft, 'name') : undefined;
  if (aircraftName !== undefined) segment.aircraft = { name: aircraftName };

  if (Array.isArray(source.passengers)) {
    segment.passengers = source.passengers
      .map((passenger: unknown): PersistedOrderSegmentPassenger | undefined =>
        toPersistedSegmentPassenger(passenger),
      )
      .filter(
        (
          passenger: PersistedOrderSegmentPassenger | undefined,
        ): passenger is PersistedOrderSegmentPassenger => passenger !== undefined,
      );
  }

  return segment;
}

export function toPersistedLocation(value: unknown): PersistedOrderLocation | undefined {
  const source = asRecord(value);
  if (!source) return undefined;

  const location: PersistedOrderLocation = {};
  const fields: Array<keyof Pick<PersistedOrderLocation, 'iata_code' | 'name' | 'city_name'>> = [
    'iata_code',
    'name',
    'city_name',
  ];
  for (const field of fields) {
    const valueAtField = readString(source, field);
    if (valueAtField !== undefined) location[field] = valueAtField;
  }

  const city = asRecord(source.city);
  const cityName = city ? readString(city, 'name') : undefined;
  if (cityName !== undefined) location.city = { name: cityName };

  return Object.keys(location).length > 0 ? location : undefined;
}

export function toPersistedCarrier(value: unknown): PersistedOrderCarrier | undefined {
  const source = asRecord(value);
  if (!source) return undefined;

  const carrier: PersistedOrderCarrier = {};
  const fields: Array<keyof Pick<PersistedOrderCarrier, 'iata_code' | 'name'>> = [
    'iata_code',
    'name',
  ];
  for (const field of fields) {
    const valueAtField = readString(source, field);
    if (valueAtField !== undefined) carrier[field] = valueAtField;
  }

  return Object.keys(carrier).length > 0 ? carrier : undefined;
}

export function toPersistedSegmentPassenger(
  value: unknown,
): PersistedOrderSegmentPassenger | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const cabinClass = readString(source, 'cabin_class');
  return cabinClass === undefined ? {} : { cabin_class: cabinClass };
}

export function toPersistedPassenger(
  value: unknown,
  preserveIdentity = false,
): PersistedOrderPassenger | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const id = readString(source, 'id');
  if (!id) return undefined;

  const passenger: PersistedOrderPassenger = { id };
  const type = readString(source, 'type');
  if (type !== undefined) passenger.type = type;
  const title = readNullableString(source, 'title');
  if (title !== undefined) passenger.title = title;

  const stringFields: Array<
    keyof Pick<
      PersistedOrderPassenger,
      'given_name' | 'family_name' | 'born_on' | 'email' | 'phone_number'
    >
  > = ['given_name', 'family_name', 'born_on', 'email', 'phone_number'];
  for (const field of stringFields) {
    const valueAtField = readNullableString(source, field);
    if (valueAtField !== undefined) {
      if (field === 'email' || field === 'phone_number') {
        passenger[field] = valueAtField === null ? null : 'REDACTED';
      } else if (preserveIdentity) {
        passenger[field] = valueAtField;
      } else {
        passenger[field] = valueAtField === null ? null : 'REDACTED';
      }
    }
  }

  return passenger;
}
