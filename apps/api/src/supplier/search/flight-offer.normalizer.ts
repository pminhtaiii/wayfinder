import { Injectable } from '@nestjs/common';
import { DuffelOffer, DuffelSegment } from '@/duffel/duffel.types';
import { FlightMatchInput } from '@/flight-match/flight-match.types';
import type { FlightSnapshot } from '@shared/booking-types';
import {
  FlightOffer,
  FlightOfferConditions,
  FlightOfferPassenger,
  FlightStoredOfferFacts,
  FlightSegment,
  NeutralStoredOfferMetadata,
  StoredOfferExpiryPolicy,
} from './flight-search.port';
import {
  ExtendedDuffelSlice,
  ExtendedDuffelOffer,
  extractLocalHour,
  capitalize,
  normalizePassengerType,
  normalizeCabinClass,
  parseISO8601Duration,
  generateDeterministicUUID,
} from './offer-fields';
import { validateAndNormalizeOffer } from './offer-validation';
import {
  getTravelFacts,
  normalizeStoredFlightSnapshot,
  readStoredOfferFacts,
  restoreStoredOffer,
} from './stored-offer';
export {
  DuffelOfferConditions,
  ExtendedDuffelSlice,
  ExtendedDuffelOffer,
  isValidIsoDateTime,
  extractLocalHour,
  parseISO8601Duration,
  generateDeterministicUUID,
} from './offer-fields';
export {
  OfferRejectionReason,
  OfferValidationResult,
  validateAndNormalizeOffer,
} from './offer-validation';

function mapSegment(seg: DuffelSegment, requestedCabinClass?: string): FlightSegment {
  const cabin = seg.passengers?.[0]?.cabin_class || requestedCabinClass || 'economy';
  return {
    supplierSegmentId: seg.id || null,
    carrierCode: seg.marketing_carrier?.iata_code || seg.operating_carrier?.iata_code || '',
    flightNumber: seg.marketing_carrier_flight_number || '',
    operatingCarrier: seg.operating_carrier?.name || seg.marketing_carrier?.name || '',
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

@Injectable()
export class FlightOfferNormalizer {
  generateDeterministicUUID(input: string): string {
    return FlightOfferNormalizer.generateDeterministicUUID(input);
  }

  static generateDeterministicUUID(input: string): string {
    return generateDeterministicUUID(input);
  }

  parseISO8601Duration(durationStr: string | null | undefined): number {
    return FlightOfferNormalizer.parseISO8601Duration(durationStr);
  }

  static parseISO8601Duration(durationStr: string | null | undefined): number {
    return parseISO8601Duration(durationStr);
  }

  normalizeOffer(
    offer: DuffelOffer,
    requestedCabinClass?: string,
    originalIndex: number = 0,
  ): FlightOffer {
    return FlightOfferNormalizer.normalizeOffer(offer, requestedCabinClass, originalIndex);
  }

  static normalizeOffer(
    offer: DuffelOffer,
    requestedCabinClass?: string,
    originalIndex: number = 0,
  ): FlightOffer {
    const travelFacts = getTravelFacts(offer);
    const id = FlightOfferNormalizer.generateDeterministicUUID(offer.id);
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
      duration += FlightOfferNormalizer.parseISO8601Duration(slice.duration);
      const segCount = slice.segments?.length ?? 0;
      if (segCount > 1) {
        stops += segCount - 1;
      }
    }

    const extendedSlice = outboundSlice as ExtendedDuffelSlice | undefined;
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

    const extendedOffer = offer as ExtendedDuffelOffer;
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

  normalizeStoredOffer(
    rawOffer: unknown,
    metadata?: NeutralStoredOfferMetadata,
  ): FlightOffer | null {
    return FlightOfferNormalizer.normalizeStoredOffer(rawOffer, metadata);
  }

  normalizeStoredFlightSnapshot(rawOffer: unknown): FlightSnapshot | null {
    return FlightOfferNormalizer.normalizeStoredFlightSnapshot(rawOffer);
  }

  normalizeStoredOfferFacts(
    rawOffer: unknown,
    expiryPolicy?: StoredOfferExpiryPolicy,
  ): FlightStoredOfferFacts {
    return FlightOfferNormalizer.normalizeStoredOfferFacts(rawOffer, expiryPolicy);
  }

  static normalizeStoredFlightSnapshot(rawOffer: unknown): FlightSnapshot | null {
    return normalizeStoredFlightSnapshot(rawOffer);
  }

  static normalizeStoredOfferFacts(
    rawOffer: unknown,
    expiryPolicy: StoredOfferExpiryPolicy = 'legacy-aliases',
  ): FlightStoredOfferFacts {
    return readStoredOfferFacts(rawOffer, expiryPolicy);
  }

  static normalizeStoredOffer(
    rawOffer: unknown,
    metadata?: NeutralStoredOfferMetadata,
  ): FlightOffer | null {
    return restoreStoredOffer(FlightOfferNormalizer.normalizeOffer, rawOffer, metadata);
  }
}

export function normalizeOffer(
  offer: DuffelOffer,
  requestedCabinClass?: string,
  originalIndex?: number,
): FlightOffer {
  return FlightOfferNormalizer.normalizeOffer(offer, requestedCabinClass, originalIndex);
}

export function normalizeStoredOffer(
  rawOffer: unknown,
  metadata?: NeutralStoredOfferMetadata,
): FlightOffer | null {
  return FlightOfferNormalizer.normalizeStoredOffer(rawOffer, metadata);
}

export function normalizeStoredOfferFacts(
  rawOffer: unknown,
  expiryPolicy?: StoredOfferExpiryPolicy,
): FlightStoredOfferFacts {
  return FlightOfferNormalizer.normalizeStoredOfferFacts(rawOffer, expiryPolicy);
}
