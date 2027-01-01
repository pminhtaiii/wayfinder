import { Injectable } from '@nestjs/common';
import type { DuffelOffer } from '@/duffel/duffel.types';
import type { FlightSnapshot } from '@shared/booking-types';
import type {
  FlightOffer,
  FlightStoredOfferFacts,
  NeutralStoredOfferMetadata,
  StoredOfferExpiryPolicy,
} from './flight-search.port';
import { generateDeterministicUUID, normalizeOffer, parseISO8601Duration } from './live-offer';
import {
  normalizeStoredFlightSnapshot,
  prepareStoredOffer,
  normalizeStoredOfferFacts,
} from './stored-snapshot';

export type {
  DuffelOfferConditions,
  ExtendedDuffelOffer,
  ExtendedDuffelSlice,
  OfferRejectionReason,
  OfferValidationResult,
} from './live-offer';
export { validateAndNormalizeOffer } from './live-offer';
export { extractLocalHour, isValidIsoDateTime } from './travel-facts';
export {
  generateDeterministicUUID,
  normalizeOffer,
  normalizeStoredOfferFacts,
  parseISO8601Duration,
};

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
    return normalizeOffer(offer, requestedCabinClass, originalIndex);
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
    return normalizeStoredOfferFacts(rawOffer, expiryPolicy);
  }

  static normalizeStoredOffer(
    rawOffer: unknown,
    metadata?: NeutralStoredOfferMetadata,
  ): FlightOffer | null {
    const stored = prepareStoredOffer(rawOffer, metadata);
    if (!stored) return null;

    const { candidate, normalizedSlices, expiresAt, passengersWereProvided } = stored;
    const normalized = FlightOfferNormalizer.normalizeOffer(
      // Required stored fields are validated above; copy normalized codes without mutating the snapshot.
      { ...candidate, expires_at: expiresAt, slices: normalizedSlices } as unknown as DuffelOffer,
      undefined,
      0,
    );

    return {
      ...normalized,
      rawSupplierPayload: rawOffer,
      passengersWereProvided,
    };
  }
}

export function normalizeStoredOffer(
  rawOffer: unknown,
  metadata?: NeutralStoredOfferMetadata,
): FlightOffer | null {
  return FlightOfferNormalizer.normalizeStoredOffer(rawOffer, metadata);
}
