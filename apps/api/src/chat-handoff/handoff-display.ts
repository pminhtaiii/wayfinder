import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { type FlightSearchPort, type FlightSegment } from '@/supplier/search/flight-search.port';
import { ChatHandoffDisplayDto } from './dto/chat-handoff-response.dto';
import { ChatHandoffTokenService } from './chat-handoff-token.service';
import { FlightOffer } from '@prisma/client';

function resolveLastSegment(offer: {
  readonly segments: readonly FlightSegment[];
  readonly returnSegments?: readonly FlightSegment[] | null;
}): FlightSegment | undefined {
  if (offer.returnSegments && offer.returnSegments.length > 0) {
    return offer.returnSegments[offer.returnSegments.length - 1];
  }
  return offer.segments[offer.segments.length - 1];
}

type JsonRecord = Record<string, unknown>;

export type AttestationOffer = {
  flightOfferId: string;
  duffelOfferId: string;
  expires_at?: string;
  expiresAt?: string;
  airline?: string;
  origin?: string;
  destination?: string;
  departureAt?: string;
  arrivalAt?: string;
  price?: string | number;
  currency?: string;
  [key: string]: unknown;
};

export type AttestationPayload = {
  userId: string;
  sessionId: string;
  version: number;
  expiresAt: string;
  offers: AttestationOffer[];
};

export type ChatHandoffSafeResolveResponse = {
  status: 'ACTIVE' | 'CLAIMED' | 'CONSUMED';
  expiresAt: string;
  offer: {
    airline: string;
    origin: string;
    destination: string;
    departureAt: string;
    arrivalAt: string;
    price: string;
    currency: string;
    adults: number;
    children: number;
    infants: number;
  };
  passengers?: Array<{ id: string; type: 'ADULT' | 'CHILD' | 'INFANT' }>;
};

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isoDateValue(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

export function firstFlightSegment(rawOffer: unknown): JsonRecord | null {
  if (!isJsonRecord(rawOffer) || !Array.isArray(rawOffer.slices)) {
    return null;
  }

  const firstSlice = rawOffer.slices[0];
  if (!isJsonRecord(firstSlice) || !Array.isArray(firstSlice.segments)) {
    return null;
  }

  const firstSegment = firstSlice.segments[0];
  return isJsonRecord(firstSegment) ? firstSegment : null;
}

export function lastFlightSegment(rawOffer: unknown): JsonRecord | null {
  if (!isJsonRecord(rawOffer) || !Array.isArray(rawOffer.slices)) {
    return null;
  }

  const lastSlice = rawOffer.slices[rawOffer.slices.length - 1];
  if (!isJsonRecord(lastSlice) || !Array.isArray(lastSlice.segments)) {
    return null;
  }

  const lastSegment = lastSlice.segments[lastSlice.segments.length - 1];
  return isJsonRecord(lastSegment) ? lastSegment : null;
}

export function handoffPassengers(
  rawOffer: JsonRecord | null,
): Array<{ id: string; type: 'ADULT' | 'CHILD' | 'INFANT' }> | null {
  if (!rawOffer || !Array.isArray(rawOffer.passengers)) return null;
  const passengers = rawOffer.passengers.map((passenger) => {
    if (!isJsonRecord(passenger)) return null;
    const id = stringValue(passenger.id);
    const type = stringValue(passenger.type)?.toUpperCase();
    return id && (type === 'ADULT' || type === 'CHILD' || type === 'INFANT') ? { id, type } : null;
  });
  return passengers.every((passenger) => passenger !== null)
    ? (passengers as Array<{ id: string; type: 'ADULT' | 'CHILD' | 'INFANT' }>)
    : null;
}

export function buildOfferDisplay(
  flightSearchPort: FlightSearchPort,
  flightOffer: FlightOffer | null,
  selectedOffer: AttestationOffer,
): ChatHandoffDisplayDto | undefined {
  const normalizedOffer = flightOffer
    ? flightSearchPort.normalizeStoredOffer(flightOffer.rawOffer, {
        supplierOfferId: flightOffer.supplierOfferId,
        totalAmount: flightOffer.price != null ? String(flightOffer.price) : undefined,
        currency: flightOffer.currency,
        departureDate: flightOffer.departureDate,
        adults: flightOffer.adults,
        children: flightOffer.children,
        infants: flightOffer.infants,
      })
    : null;

  const firstSegment = normalizedOffer?.segments[0];
  const lastSegment = normalizedOffer ? resolveLastSegment(normalizedOffer) : null;

  const airline =
    firstSegment?.operatingCarrier ||
    normalizedOffer?.airline ||
    stringValue(selectedOffer?.airline) ||
    'Unknown Airline';

  const origin =
    normalizedOffer?.departureAirport || flightOffer?.origin || stringValue(selectedOffer?.origin);

  const destination =
    normalizedOffer?.arrivalAirport ||
    flightOffer?.destination ||
    stringValue(selectedOffer?.destination);

  const departureAt = firstSegment?.departureTime || stringValue(selectedOffer?.departureAt);

  const arrivalAt = lastSegment?.arrivalTime || stringValue(selectedOffer?.arrivalAt);

  const price =
    normalizedOffer?.totalAmount ??
    (flightOffer
      ? String(flightOffer.price)
      : selectedOffer?.price !== undefined
        ? String(selectedOffer.price)
        : undefined);

  const currency =
    normalizedOffer?.currency ?? flightOffer?.currency ?? stringValue(selectedOffer?.currency);

  if (!origin && !destination && !departureAt) {
    return undefined;
  }

  return {
    airline,
    origin: origin ?? '',
    destination: destination ?? '',
    departureAt: departureAt ?? '',
    arrivalAt: arrivalAt ?? '',
    price: price ?? '',
    currency: currency ?? '',
  };
}
export async function resolveSafeOffer(
  handoff: unknown,
  prisma: PrismaService,
  tokenService: ChatHandoffTokenService,
  flightSearchPort: FlightSearchPort,
): Promise<ChatHandoffSafeResolveResponse> {
  if (!isJsonRecord(handoff)) {
    throw new NotFoundException({
      code: 'HANDOFF_NOT_FOUND',
      message: 'Handoff not found',
    });
  }

  if (handoff.consumedAt !== null && handoff.consumedAt !== undefined) {
    throw new ConflictException({
      code: 'HANDOFF_ALREADY_CONSUMED',
      message: 'Handoff already consumed',
    });
  }

  const now = new Date();
  const claimExpiresAt = isoDateValue(handoff.claimExpiresAt);
  const claimRecoverAfter = isoDateValue(handoff.claimRecoverAfter);
  if (
    (claimExpiresAt && new Date(claimExpiresAt) > now) ||
    (claimRecoverAfter && new Date(claimRecoverAfter) > now)
  ) {
    throw new ConflictException({
      code: 'HANDOFF_IN_PROGRESS',
      message: 'Handoff in progress',
    });
  }

  const flightOfferId = stringValue(handoff.flightOfferId);
  const supplierOfferIdHash = stringValue(handoff.supplierOfferIdHash);
  const expiresAt = isoDateValue(handoff.expiresAt);
  if (!flightOfferId || !supplierOfferIdHash || !expiresAt) {
    throw new NotFoundException({
      code: 'HANDOFF_NOT_FOUND',
      message: 'Handoff offer unavailable',
    });
  }

  const flightOffer = await prisma.flightOffer.findUnique({
    where: { id: flightOfferId },
    select: {
      supplierOfferId: true,
      origin: true,
      destination: true,
      adults: true,
      children: true,
      infants: true,
      price: true,
      currency: true,
      rawOffer: true,
    },
  });
  if (!flightOffer) {
    throw new NotFoundException({
      code: 'HANDOFF_NOT_FOUND',
      message: 'Handoff offer unavailable',
    });
  }

  const computedSupplierOfferIdHash = tokenService.hashToken(flightOffer.supplierOfferId);
  if (computedSupplierOfferIdHash !== supplierOfferIdHash) {
    throw new NotFoundException({
      code: 'HANDOFF_NOT_FOUND',
      message: 'Handoff offer unavailable',
    });
  }

  const normalizedOffer = flightSearchPort.normalizeStoredOffer(flightOffer.rawOffer, {
    supplierOfferId: flightOffer.supplierOfferId,
    totalAmount: flightOffer.price != null ? String(flightOffer.price) : undefined,
    currency: flightOffer.currency,
    adults: flightOffer.adults,
    children: flightOffer.children,
    infants: flightOffer.infants,
  });
  const hadOriginalPassengers = normalizedOffer?.passengersWereProvided ?? false;
  if (
    !normalizedOffer ||
    !normalizedOffer.offerExpiresAt ||
    new Date(normalizedOffer.offerExpiresAt) <= new Date()
  ) {
    throw new GoneException({
      code: 'HANDOFF_OFFER_STALE',
      message: 'Handoff offer is stale',
    });
  }

  const firstSegment = normalizedOffer.segments[0];
  const lastSegment = resolveLastSegment(normalizedOffer);

  if (!firstSegment || !lastSegment) {
    throw new NotFoundException('Handoff offer unavailable');
  }

  const departureAt = firstSegment.departureTime;
  const arrivalAt = lastSegment.arrivalTime;
  if (!departureAt || !arrivalAt) {
    throw new NotFoundException('Handoff offer unavailable');
  }

  const airline = firstSegment.operatingCarrier || normalizedOffer.airline || 'Unknown Airline';

  const origin = normalizedOffer.departureAirport || flightOffer.origin;
  const destination = normalizedOffer.arrivalAirport || flightOffer.destination;

  const passengers = normalizedOffer.passengers.map((p) => ({
    id: p.supplierPassengerId,
    type: p.type,
  }));

  return {
    status: 'ACTIVE',
    expiresAt,
    offer: {
      airline,
      origin,
      destination,
      departureAt,
      arrivalAt,
      price: String(flightOffer.price),
      currency: flightOffer.currency,
      adults: flightOffer.adults,
      children: flightOffer.children,
      infants: flightOffer.infants,
    },
    ...(hadOriginalPassengers && passengers.length > 0 ? { passengers } : {}),
  };
}
