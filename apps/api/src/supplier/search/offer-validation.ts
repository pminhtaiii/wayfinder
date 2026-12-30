import { DuffelOffer, DuffelSegment } from '@/duffel/duffel.types';
import { FlightMatchInput } from '@/flight-match/flight-match.types';
import {
  extractLocalHour,
  extractCarrierInfo,
  parseISO8601Duration,
  generateDeterministicUUID,
} from './offer-fields';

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

export function validateAndNormalizeOffer(
  offer: DuffelOffer,
  originalIndex: number,
): OfferValidationResult {
  if (
    !offer ||
    typeof offer !== 'object' ||
    !offer.id ||
    typeof offer.id !== 'string' ||
    !offer.id.trim()
  ) {
    return { success: false, reason: 'MALFORMED_OFFER' };
  }

  if (!offer.slices || !Array.isArray(offer.slices) || offer.slices.length === 0) {
    return { success: false, reason: 'MISSING_SLICES_OR_SEGMENTS' };
  }

  for (const slice of offer.slices) {
    if (
      !slice ||
      !slice.segments ||
      !Array.isArray(slice.segments) ||
      slice.segments.length === 0
    ) {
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

      extractCarrierInfo(
        segment.marketing_carrier,
        carrierCodesSet,
        carrierCodes,
        carrierNamesByCode,
      );
      extractCarrierInfo(
        segment.operating_carrier,
        carrierCodesSet,
        carrierCodes,
        carrierNamesByCode,
      );
    }

    const baggages = longestSliceSeg?.passengers?.[0]?.baggages;
    if (baggages !== undefined && baggages !== null) {
      const hasCheckedInSlice = baggages.some(
        (b) => b.type?.toLowerCase() === 'checked' && (b.quantity === undefined || b.quantity > 0),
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

  const hasCheckedBaggage: boolean | null = hasOmittedBaggageSlice ? null : allSlicesHaveChecked;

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
      carrierNamesByCode:
        Object.keys(carrierNamesByCode).length > 0 ? carrierNamesByCode : undefined,
      cabinClass: longestCabinClass,
      hasCheckedBaggage,
      originalIndex,
    },
  };
}
