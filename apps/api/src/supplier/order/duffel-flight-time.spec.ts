import {
  adapter,
  mockControl,
  mockOrdersList,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';
import { sameFlightTime } from './duffel-flight-time';
import { validateOfferItinerary } from './duffel-supplier-values';

const segment = {
  origin: { iata_code: 'JFK' },
  destination: { iata_code: 'LAX' },
  departing_at: '2026-10-01T17:00:00',
  arriving_at: '2026-10-01T16:30:00',
};
const slices = [{ segments: [segment] }];

it('accepts westbound airport-local times without comparing the two clocks', () => {
  expect(validateOfferItinerary({ slices })).toEqual(slices);
});

it.each(['2026-02-30T16:30:00', '2026-10-01T25:30:00', 'invalid'])(
  'rejects an invalid local arrival %s',
  (arriving_at) => {
    const segments = [{ ...segment, arriving_at }];
    expect(() => validateOfferItinerary({ slices: [{ segments }] })).toThrow();
  },
);

it('matches equivalent instants but never assumes local times are UTC', () => {
  expect(sameFlightTime(segment.departing_at, segment.departing_at + 'Z')).toBe(false);
  expect(sameFlightTime(segment.departing_at + '-04:00', '2026-10-01T21:00:00Z')).toBe(true);
});

it.each([true, false])(
  'discovers a westbound candidate with sliced criteria = %s',
  async (sliced) => {
    const candidate = {
      ...rawDuffelOrder,
      offer_id: 'off_test_123',
      live_mode: false,
      supplier_account_id: 'acc_test_123',
      slices,
    };
    mockOrdersList.mockResolvedValueOnce({ data: [candidate], meta: { after: null } });
    const segments = [
      {
        originIata: 'JFK',
        destinationIata: 'LAX',
        departureDate: segment.departing_at,
        arrivalDate: segment.arriving_at,
      },
    ];
    const result = await adapter.discoverCandidates(
      {
        ...candidate.metadata,
        offerId: candidate.offer_id,
        supplierEnvironment: 'test',
        supplierAccountId: candidate.supplier_account_id,
        expectedDepartureDate: sliced ? segment.departing_at : '2026-10-01',
        ...(sliced ? { expectedSlices: [{ segments }] } : { expectedItinerary: segments }),
        expectedPassengers: candidate.passengers.map((p) => ({
          givenName: p.given_name,
          familyName: p.family_name,
          dateOfBirth: p.born_on,
          type: 'adult',
        })),
      },
      mockControl,
    );
    expect(result.matchStatus).toBe('SINGLE_MATCHED');
  },
);
