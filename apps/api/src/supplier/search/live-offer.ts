import * as crypto from 'crypto';
import type { DuffelOffer, DuffelSegment, DuffelSlice } from '@/duffel/duffel.types';
import type { FlightMatchInput } from '@/flight-match/flight-match.types';
import type {
  FlightOffer,
  FlightOfferConditions,
  FlightOfferPassenger,
  FlightSegment,
} from './flight-search.port';
import { extractLocalHour, getTravelFacts } from './travel-facts';

export type DuffelOfferConditions = {
  refund_before_departure?: {
    allowed: boolean;
    penalty_amount?: string | null;
    penalty_currency?: string | null;
  } | null;
  change_before_departure?: {
    allowed: boolean;
    penalty_amount?: string | null;
    penalty_currency?: string | null;
  } | null;
};

export type ExtendedDuffelSlice = DuffelSlice & {
  fare_brand_name?: string | null;
};

export type ExtendedDuffelOffer = DuffelOffer & {
  expires_at?: string | null;
  conditions?: DuffelOfferConditions | null;
  slices: ExtendedDuffelSlice[];
};

export type OfferRejectionReason =
  | 'MALFORMED_OFFER'
  | 'MISSING_SLICES_OR_SEGMENTS'
  | 'INVALID_PRICE'
  | 'INVALID_DURATION'
  | 'INVALID_STOPS'
  | 'INVALID_TIMESTAMP'
  | 'MIXED_CURRENCY';

export type OfferValidationResult =
  | { readonly success: true; readonly offer: FlightMatchInput }
  | { readonly success: false; readonly reason: OfferRejectionReason };

function capitalize(str: string | null | undefined): string | null {
  if (!str) return null;
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

function normalizePassengerType(rawType?: unknown): 'ADULT' | 'CHILD' | 'INFANT' {
  if (!rawType || typeof rawType !== 'string') return 'ADULT';
  const lower = rawType.trim().toLowerCase();
  if (lower.startsWith('child')) return 'CHILD';
  if (lower.startsWith('infant')) return 'INFANT';
  return 'ADULT';
}

function normalizeCabinClass(
  rawCabin?: string | null,
): 'economy' | 'premium_economy' | 'business' | 'first' {
  if (!rawCabin) return 'economy';
  const lower = rawCabin.trim().toLowerCase();
  if (lower === 'premium_economy' || lower === 'business' || lower === 'first') {
    return lower;
  }
  return 'economy';
}

function extractCarrierInfo(
  carrier: { readonly iata_code?: string | null; readonly name?: string | null } | undefined | null,
  carrierCodesSet: Set<string>,
  carrierCodes: string[],
  carrierNamesByCode: Record<string, string>,
): void {
  if (!carrier?.iata_code) return;
  const code = carrier.iata_code.trim().toUpperCase();
  if (!code) return;

  if (!carrierCodesSet.has(code)) {
    carrierCodesSet.add(code);
    carrierCodes.push(code);
  }
  if (carrier.name && !carrierNamesByCode[code]) {
    carrierNamesByCode[code] = carrier.name.trim();
  }
}

export function parseISO8601Duration(durationStr: string | null | undefined): number {
  if (!durationStr) return 0;
  const regex = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
  const matches = durationStr.match(regex);
  if (!matches) return 0;
  const days = parseInt(matches[1] || '0', 10);
  const hours = parseInt(matches[2] || '0', 10);
  const minutes = parseInt(matches[3] || '0', 10);
  return days * 1440 + hours * 60 + minutes;
}

export function generateDeterministicUUID(input: string): string {
  const hash = crypto.createHash('sha256').update(input).digest('hex');
  return [
    hash.substring(0, 8),
    hash.substring(8, 12),
    '4' + hash.substring(13, 16),
    '8' + hash.substring(17, 20),
    hash.substring(20, 32),
  ].join('-');
}

function mapSegment(seg: DuffelSegment, requestedCabinClass?: string): FlightSegment {
  const cabin = seg.passengers?.[0]?.cabin_class || requestedCabinClass || 'economy';
  return {
    supplierSegmentId: seg.id || null,
    carrierCode:
      seg.marketing_carrier?.iata_code ||
      seg.operating_carrier?.iata_code ||
      '',
    flightNumber: seg.marketing_carrier_flight_number || '',
    operatingCarrier:
      seg.operating_carrier?.name ||
      seg.marketing_carrier?.name ||
      '',
    departureAirport: seg.origin?.iata_code || '',
    departureTerminal: seg.origin_terminal || null,
    departureTime: seg.departing_at || '',
    arrivalAirport: seg.destination?.iata_code || '',
    arrivalTerminal: seg.destination_terminal || null,
    arrivalTime: seg.arriving_at || '',
    duration: parseISO8601Duration(seg.duration),
    aircraft: seg.aircraft?.name || null,
    cabinClass: normalizeCabinClass(cabin),
  };
}

export function validateAndNormalizeOffer(
  offer: DuffelOffer,
  originalIndex: number,
): OfferValidationResult {
  if (!offer || typeof offer !== 'object' || !offer.id || typeof offer.id !== 'string' || !offer.id.trim()) {
    return { success: false, reason: 'MALFORMED_OFFER' };
  }

  if (!offer.slices || !Array.isArray(offer.slices) || offer.slices.length === 0) {
    return { success: false, reason: 'MISSING_SLICES_OR_SEGMENTS' };
  }

  for (const slice of offer.slices) {
    if (!slice || !slice.segments || !Array.isArray(slice.segments) || slice.segments.length === 0) {
      return { success: false, reason: 'MISSING_SLICES_OR_SEGMENTS' };
    }
  }

  if (
    !offer.total_amount ||
    typeof offer.total_amount !== 'string' ||
    !offer.total_amount.trim() ||
    !offer.total_currency ||
    typeof offer.total_currency !== 'string' ||
    !offer.total_currency.trim()
  ) {
    return { success: false, reason: 'INVALID_PRICE' };
  }

  const price = parseFloat(offer.total_amount);
  if (isNaN(price) || !Number.isFinite(price) || price <= 0) {
    return { success: false, reason: 'INVALID_PRICE' };
  }

  const outboundSlice = offer.slices[0];
  const outboundSegments = outboundSlice.segments;
  const firstOutboundSegment = outboundSegments[0];
  const lastOutboundSegment = outboundSegments[outboundSegments.length - 1];

  const outboundDepartureHour = extractLocalHour(firstOutboundSegment?.departing_at);
  const outboundArrivalHour = extractLocalHour(lastOutboundSegment?.arriving_at);

  if (outboundDepartureHour === null || outboundArrivalHour === null) {
    return { success: false, reason: 'INVALID_TIMESTAMP' };
  }

  let duration = 0;
  let stops = 0;
  let maxSegmentDuration = -1;
  let longestCabinClass = 'economy';

  const carrierCodesSet = new Set<string>();
  const carrierCodes: string[] = [];
  const carrierNamesByCode: Record<string, string> = {};

  let hasOmittedBaggageSlice = false;
  let allSlicesHaveChecked = true;

  for (const slice of offer.slices) {
    const sliceDuration = parseISO8601Duration(slice.duration);
    duration += sliceDuration;

    const segCount = slice.segments?.length ?? 0;
    if (segCount > 1) {
      stops += segCount - 1;
    }

    let longestSliceSeg: DuffelSegment | null = null;
    let maxSliceSegDuration = -1;

    for (const segment of slice.segments ?? []) {
      const segDuration = parseISO8601Duration(segment.duration);

      if (segDuration > maxSegmentDuration) {
        maxSegmentDuration = segDuration;
        const cabin = segment.passengers?.[0]?.cabin_class;
        longestCabinClass = cabin ? cabin.trim().toLowerCase() : 'economy';
      }

      if (segDuration > maxSliceSegDuration) {
        maxSliceSegDuration = segDuration;
        longestSliceSeg = segment;
      }

      extractCarrierInfo(segment.marketing_carrier, carrierCodesSet, carrierCodes, carrierNamesByCode);
      extractCarrierInfo(segment.operating_carrier, carrierCodesSet, carrierCodes, carrierNamesByCode);
    }

    const baggages = longestSliceSeg?.passengers?.[0]?.baggages;
    if (baggages !== undefined && baggages !== null) {
      const hasCheckedInSlice = baggages.some(
        (b) =>
          b.type?.toLowerCase() === 'checked' &&
          (b.quantity === undefined || b.quantity > 0),
      );
      if (!hasCheckedInSlice) {
        allSlicesHaveChecked = false;
      }
    } else {
      hasOmittedBaggageSlice = true;
    }
  }

  if (duration <= 0 || !Number.isFinite(duration)) {
    return { success: false, reason: 'INVALID_DURATION' };
  }

  if (stops < 0 || !Number.isInteger(stops) || !Number.isFinite(stops)) {
    return { success: false, reason: 'INVALID_STOPS' };
  }

  const hasCheckedBaggage: boolean | null = hasOmittedBaggageSlice
    ? null
    : allSlicesHaveChecked;

  return {
    success: true,
    offer: {
      id: generateDeterministicUUID(offer.id),
      price,
      currency: offer.total_currency,
      stops,
      duration,
      outboundDepartureHour,
      outboundArrivalHour,
      carrierCodes,
      carrierNamesByCode: Object.keys(carrierNamesByCode).length > 0 ? carrierNamesByCode : undefined,
      cabinClass: longestCabinClass,
      hasCheckedBaggage,
      originalIndex,
    },
  };
}

export function normalizeOffer(
  offer: DuffelOffer,
  requestedCabinClass?: string,
  originalIndex: number = 0,
): FlightOffer {
  const travelFacts = getTravelFacts(offer);
  const id = generateDeterministicUUID(offer.id);
  const outboundSlice = offer.slices?.[0];
  const outboundSegments = outboundSlice?.segments ?? [];
  const firstSegment = outboundSegments[0];
  const lastSegment = outboundSegments[outboundSegments.length - 1];

  const price = parseFloat(offer.total_amount);
  const currency = offer.total_currency;

  const airline =
    firstSegment?.marketing_carrier?.name ||
    firstSegment?.operating_carrier?.name ||
    'Unknown Airline';

  const flightNumber =
    (firstSegment?.marketing_carrier?.iata_code ?? '') +
    (firstSegment?.marketing_carrier_flight_number ?? '');

  const departureAirport = firstSegment?.origin?.iata_code ?? '';
  const arrivalAirport = lastSegment?.destination?.iata_code ?? '';
  const departureTime = firstSegment?.departing_at ?? '';
  const arrivalTime = lastSegment?.arriving_at ?? '';

  let duration = 0;
  let stops = 0;
  for (const slice of offer.slices ?? []) {
    duration += parseISO8601Duration(slice.duration);
    const segCount = slice.segments?.length ?? 0;
    if (segCount > 1) {
      stops += segCount - 1;
    }
  }

  const extendedSlice: ExtendedDuffelSlice | undefined = outboundSlice;
  const rawCabin = firstSegment?.passengers?.[0]?.cabin_class || requestedCabinClass || null;
  const fareClass = extendedSlice?.fare_brand_name || (rawCabin ? capitalize(rawCabin) : null);

  const segmentBaggage = firstSegment?.passengers?.[0]?.baggages;
  let baggageAllowance: string | null = null;
  if (segmentBaggage && segmentBaggage.length > 0) {
    const bag = segmentBaggage[0];
    baggageAllowance =
      bag.quantity === undefined && bag.weight !== undefined
        ? `${bag.weight}${(bag.weight_unit || 'kg').toLowerCase()} ${bag.type}`
        : `${bag.quantity || 0} ${bag.type} bag(s)`;
  }

  const passengers: readonly FlightOfferPassenger[] = (offer.passengers ?? []).map((p) => ({
    supplierPassengerId: p.id,
    type: normalizePassengerType(p.type),
  }));

  const segments: readonly FlightSegment[] = outboundSegments.map((seg) =>
    mapSegment(seg, requestedCabinClass),
  );

  const returnSegments: readonly FlightSegment[] | null =
    (offer.slices?.length ?? 0) > 1 && (offer.slices[1]?.segments?.length ?? 0) > 0
      ? offer.slices[1].segments.map((seg) => mapSegment(seg, requestedCabinClass))
      : null;

  const extendedOffer: ExtendedDuffelOffer = offer;
  const cond = extendedOffer.conditions;
  const conditions: FlightOfferConditions = {
    refundable: Boolean(cond?.refund_before_departure?.allowed),
    changeable: Boolean(cond?.change_before_departure?.allowed),
    changeBeforeDeparture: cond?.change_before_departure
      ? {
          allowed: Boolean(cond.change_before_departure.allowed),
          penaltyAmount: cond.change_before_departure.penalty_amount ?? null,
          penaltyCurrency: cond.change_before_departure.penalty_currency ?? null,
        }
      : null,
  };

  const validation = validateAndNormalizeOffer(offer, originalIndex);
  const matchInput: FlightMatchInput = validation.success
    ? validation.offer
    : {
        id,
        price,
        currency,
        stops,
        duration,
        outboundDepartureHour: extractLocalHour(firstSegment?.departing_at) ?? 0,
        outboundArrivalHour: extractLocalHour(lastSegment?.arriving_at) ?? 0,
        carrierCodes: [],
        cabinClass: 'economy',
        hasCheckedBaggage: null,
        originalIndex,
      };

  return {
    id,
    supplierOfferId: offer.id,
    totalAmount: offer.total_amount,
    price,
    currency,
    offerExpiresAt: extendedOffer.expires_at ?? null,
    ...travelFacts,
    passengers,
    airline,
    flightNumber,
    departureAirport,
    arrivalAirport,
    departureTime,
    arrivalTime,
    duration,
    stops,
    fareClass,
    baggageAllowance,
    segments,
    returnSegments,
    conditions,
    matchInput,
    rawSupplierPayload: offer,
  };
}
