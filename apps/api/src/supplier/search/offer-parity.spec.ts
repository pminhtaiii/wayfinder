import { Test } from '@nestjs/testing';
import type { DuffelOffer } from '@/duffel/duffel.types';
import { DuffelSearchAdapter } from './duffel-search.adapter';
import { DuffelSearchService } from './duffel-search.service';
import {
  FlightOfferNormalizer,
  normalizeOffer,
  normalizeStoredOffer,
  normalizeStoredOfferFacts,
  validateAndNormalizeOffer,
} from './flight-offer.normalizer';

function overnight(): DuffelOffer {
  const origin = { id: 'a', type: 'airport', name: 'A', iata_code: 'SFO', iata_country_code: 'US' };
  const destination = { id: 'b', type: 'airport', name: 'B', iata_code: 'YYZ', iata_country_code: 'CA' };
  return {
    id: 'off_boundary',
    total_amount: '450.50',
    total_currency: 'USD',
    passengers: [{ id: 'p1', type: 'adult' }, { id: 'p2', type: 'child' }],
    passenger_identity_documents_required: false,
    slices: [{
      id: 'out',
      duration: 'PT5H30M',
      origin,
      destination,
      segments: [{
        id: 'leg',
        duration: 'PT5H30M',
        departing_at: '2028-02-29T23:15:00-08:00',
        arriving_at: '2028-03-01T07:45:00-05:00',
        origin,
        destination,
        marketing_carrier: { id: 'm', name: 'Market', iata_code: 'MK' },
        operating_carrier: { id: 'o', name: 'Operate', iata_code: 'OP' },
        marketing_carrier_flight_number: '42',
        passengers: [{ passenger_id: 'p1', cabin_class: 'business' }],
      }],
    }],
  };
}

const expectedOffer = {
  id: 'af980cfb-0c1a-434f-863a-a14f6bd9b8bd',
  supplierOfferId: 'off_boundary',
  duration: 330,
  travelScope: 'INTERNATIONAL',
  tripCompletionDate: '2028-03-01',
  airline: 'Market',
  flightNumber: 'MK42',
  passengers: [
    { supplierPassengerId: 'p1', type: 'ADULT' },
    { supplierPassengerId: 'p2', type: 'CHILD' },
  ],
  segments: [{
    supplierSegmentId: 'leg', operatingCarrier: 'Operate', carrierCode: 'MK',
    cabinClass: 'business', duration: 330,
  }],
  matchInput: {
    outboundDepartureHour: 23,
    outboundArrivalHour: 7,
    carrierCodes: ['MK', 'OP'],
    cabinClass: 'business',
    hasCheckedBaggage: null,
  },
};

describe('supplier offer representations', () => {
  it('preserves local hours across offsets and the operating airline on a stored itinerary', () => {
    const raw = overnight();
    expect(normalizeOffer(raw)).toMatchObject(expectedOffer);
    expect(normalizeStoredOffer(raw)).toMatchObject({ ...expectedOffer, passengersWereProvided: true });
    expect(FlightOfferNormalizer.normalizeStoredFlightSnapshot(raw)).toMatchObject({
      totalDuration: 'PT5H30M',
      cabinClass: 'business',
      segments: [{
        supplierSegmentId: 'leg',
        airline: { iataCode: 'OP', name: 'Operate' },
        departureAt: '2028-02-29T23:15:00-08:00',
        arrivalAt: '2028-03-01T07:45:00-05:00',
      }],
    });
  });

  it('omits rejected live results without renumbering the remaining offer', async () => {
    const missing = overnight();
    missing.slices[0].segments = [];
    const invalid = overnight();
    invalid.slices[0].segments[0].arriving_at = '2028-02-30T07:45:00-05:00';
    const badDuration = overnight();
    badDuration.slices[0].duration = 'PT5Hjunk';
    const module = await Test.createTestingModule({
      providers: [
        DuffelSearchService,
        FlightOfferNormalizer,
        {
          provide: DuffelSearchAdapter,
          useValue: {
            searchOffers: jest.fn().mockResolvedValue({ offers: [missing, invalid, badDuration, overnight()] }),
          },
        },
      ],
    }).compile();
    try {
      const result = await module.get(DuffelSearchService).search({
        origin: 'SFO', destination: 'YYZ', departureDate: '2028-02-29',
        adults: 1, children: 1, infants: 0, cabinClass: 'business',
      }, 'user');
      expect(result.offers).toHaveLength(1);
      expect(result.offers[0]).toMatchObject(expectedOffer);
      expect(result.offers[0].matchInput.originalIndex).toBe(3);
    } finally {
      await module.close();
    }
  });

  it('distinguishes missing slices from an empty slice when reading a snapshot', () => {
    const raw = overnight();
    raw.slices[0].segments = [];
    expect(validateAndNormalizeOffer(raw, 0)).toEqual({ success: false, reason: 'MISSING_SLICES_OR_SEGMENTS' });
    expect(normalizeStoredOffer(raw)).toBeNull();
    expect(FlightOfferNormalizer.normalizeStoredFlightSnapshot(raw)).toEqual({
      segments: [], totalDuration: 'PT5H30M', cabinClass: 'economy', stops: 0,
    });
    raw.slices = [];
    expect(FlightOfferNormalizer.normalizeStoredFlightSnapshot(raw)).toBeNull();
  });

  it('rejects impossible arrivals but retains the original timestamp in the snapshot', () => {
    const raw = overnight();
    const impossible = '2028-02-30T07:45:00-05:00';
    raw.slices[0].segments[0].arriving_at = impossible;
    expect(validateAndNormalizeOffer(raw, 0)).toEqual({ success: false, reason: 'INVALID_TIMESTAMP' });
    expect(normalizeStoredOffer(raw)).toBeNull();
    expect(normalizeStoredOfferFacts(raw).tripCompletionDate).toBeNull();
    expect(FlightOfferNormalizer.normalizeStoredFlightSnapshot(raw)?.segments[0].arrivalAt).toBe(impossible);
  });

  it('keeps the snapshot duration prefix even though live admission requires a complete duration', () => {
    const raw = overnight();
    raw.slices[0].duration = 'PT5Hjunk';
    expect(validateAndNormalizeOffer(raw, 0)).toEqual({ success: false, reason: 'INVALID_DURATION' });
    expect(normalizeStoredOffer(raw)).toMatchObject({ duration: 0, matchInput: { carrierCodes: [], duration: 0 } });
    expect(FlightOfferNormalizer.normalizeStoredFlightSnapshot(raw)?.totalDuration).toBe('PT5H');
  });

  it('applies the requested cabin only to the live display when segment details are absent', () => {
    const raw = overnight();
    delete raw.slices[0].segments[0].passengers;
    expect(normalizeOffer(raw, 'first')).toMatchObject({
      fareClass: 'First', segments: [{ cabinClass: 'first' }], matchInput: { cabinClass: 'economy' },
    });
    expect(normalizeStoredOffer(raw)).toMatchObject({
      fareClass: null, baggageAllowance: null, offerExpiresAt: null, returnSegments: null,
      segments: [{ cabinClass: 'economy', aircraft: null, departureTerminal: null }],
    });
  });
});
