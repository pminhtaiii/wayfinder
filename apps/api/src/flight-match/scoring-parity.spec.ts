import { Test, type TestingModule } from '@nestjs/testing';
import { FlightSearchOrchestratorService } from '@/flights/flight-search-orchestrator.service';
import { ProfileService } from '@/profile/profile.service';
import type { FlightOffer } from '@/supplier/search/flight-search.port';
import { CategoryRankerService } from './category-ranker.service';
import { FlightMatchScorerService } from './flight-match-scorer.service';
import type { FlightMatchInput, ScoredOffer, ScoringPreferences } from './flight-match.types';

let fixture: TestingModule;
let scorer: FlightMatchScorerService;

const noPreferences: ScoringPreferences = {
  preferredAirlines: [],
  blacklistedAirlines: [],
  classPreference: null,
  preferredDepartureWindow: null,
  preferredArrivalWindow: null,
  maxStops: null,
  priceSensitivity: null,
  requiresCheckedBaggage: null,
};
const preferences: ScoringPreferences = {
  ...noPreferences,
  preferredAirlines: ['BA'],
  blacklistedAirlines: ['XX'],
  classPreference: 'business',
  preferredDepartureWindow: { start: 7, end: 9 },
  preferredArrivalWindow: { start: 9, end: 11 },
  requiresCheckedBaggage: true,
};
const best: FlightMatchInput = {
  id: 'best', price: 100, currency: 'USD', duration: 100, stops: 0,
  outboundDepartureHour: 8, outboundArrivalHour: 10, carrierCodes: ['BA'],
  cabinClass: 'business', hasCheckedBaggage: true, originalIndex: 2,
};
const other: FlightMatchInput = {
  id: 'other', price: 300, currency: 'USD', duration: 300, stops: 2,
  outboundDepartureHour: 16, outboundArrivalHour: 21, carrierCodes: ['UA'],
  cabinClass: 'economy', hasCheckedBaggage: null, originalIndex: 1,
};
const blocked = {
  ...best, id: 'blocked', price: 1, duration: 1, carrierCodes: ['XX'], originalIndex: 0,
};
const offers = [blocked, other, best];

beforeAll(async () => {
  fixture = await Test.createTestingModule({
    providers: [
      FlightSearchOrchestratorService, FlightMatchScorerService, CategoryRankerService,
      { provide: ProfileService, useValue: { getScoringPreferences: async () => preferences } },
    ],
  }).compile();
  scorer = fixture.get(FlightMatchScorerService);
});

afterAll(() => fixture.close());

function ranking(results: readonly ScoredOffer[]): Array<[string, boolean, number | null]> {
  return results.map(({ offer, matchResult }) => [
    offer.id, matchResult.eligibility.eligible, matchResult.score,
  ]);
}

function breakdown(result: ScoredOffer): Array<[string, number, string]> {
  return result.matchResult.breakdown.map(d => [d.dimension, d.contribution, d.explanation.key]);
}

it('ranks on all eight dimensions using only eligible offers for medians', () => {
  const results = scorer.scoreAll(offers, preferences);
  expect(ranking(results)).toEqual([
    ['best', true, 93], ['other', true, 15], ['blocked', false, null],
  ]);
  expect(breakdown(results[0])).toEqual([
    ['PRICE', 0.15, 'match.price.below_median'],
    ['AIRLINE', 0.15, 'match.airline.preferred'],
    ['ARRIVAL_SCHEDULE', 0.15, 'match.arrival.in_window'],
    ['STOPS', 0.12, 'match.stops.relative'],
    ['CABIN', 0.1, 'match.cabin.exact'],
    ['DEPARTURE_SCHEDULE', 0.1, 'match.departure.in_window'],
    ['BAGGAGE', 0.1, 'match.baggage.checked_included'],
    ['DURATION', 0.06, 'match.duration.below_median'],
  ]);
  expect(breakdown(results[1])).toEqual([
    ['PRICE', 0.05, 'match.price.above_median'],
    ['AIRLINE', 0.075, 'match.airline.neutral'],
    ['ARRIVAL_SCHEDULE', 0, 'match.arrival.outside_window'],
    ['STOPS', 0, 'match.stops.relative'],
    ['CABIN', 0, 'match.cabin.mismatch'],
    ['DEPARTURE_SCHEDULE', 0, 'match.departure.outside_window'],
    ['BAGGAGE', 0, 'match.baggage.checked_missing'],
    ['DURATION', 0.02, 'match.duration.above_median'],
  ]);
});

it('keeps input order and unscaled price and duration weights for scoreOffers', () => {
  const results = scorer.scoreOffers(offers, preferences);
  expect(ranking(results)).toEqual([
    ['blocked', false, null], ['other', true, 7], ['best', true, 21],
  ]);
  expect(breakdown(results[2])).toEqual([
    ['PRICE', 0.15, 'match.price.below_median'],
    ['DURATION', 0.06, 'match.duration.below_median'],
  ]);
});

it('retains violations without scores when no eligible offer remains', () => {
  for (const results of [scorer.scoreAll([blocked], preferences), scorer.scoreOffers([blocked], preferences)]) {
    expect(ranking(results)).toEqual([['blocked', false, null]]);
    expect(results[0].matchResult).toMatchObject({
      matchLevel: null,
      breakdown: [],
      eligibility: { violations: [{ explanation: { key: 'constraint.airline.blacklisted' } }] },
    });
  }
});

it('keeps the baseline pool for ties without preferences', () => {
  const earlier = { ...best, id: 'earlier', originalIndex: 0 };
  const tied = [best, earlier];
  const results = scorer.scoreAll(tied, noPreferences);
  expect(ranking(results)).toEqual([['earlier', true, 65], ['best', true, 65]]);
  expect(breakdown(results[0])).toEqual([
    ['PRICE', 0.25, 'match.price.at_median'],
    ['AIRLINE', 0, 'match.airline.neutral'],
    ['ARRIVAL_SCHEDULE', 0, 'match.arrival.near_window'],
    ['STOPS', 0.3, 'match.stops.relative'],
    ['CABIN', 0, 'match.cabin.mismatch'],
    ['DEPARTURE_SCHEDULE', 0, 'match.departure.near_window'],
    ['BAGGAGE', 0, 'match.baggage.not_required'],
    ['DURATION', 0.1, 'match.duration.at_median'],
  ]);
  expect(ranking(scorer.scoreOffers(tied, noPreferences))).toEqual([
    ['best', true, 14], ['earlier', true, 14],
  ]);
});

function searchOffer(matchInput: FlightMatchInput): FlightOffer {
  return {
    id: matchInput.id, supplierOfferId: matchInput.id, price: matchInput.price,
    totalAmount: String(matchInput.price), currency: matchInput.currency, offerExpiresAt: null,
    passengers: [], airline: matchInput.carrierCodes[0], flightNumber: '100',
    departureAirport: 'SFO', arrivalAirport: 'JFK', departureTime: '2027-08-01T08:00:00',
    arrivalTime: '2027-08-01T10:00:00', duration: matchInput.duration, stops: matchInput.stops,
    fareClass: matchInput.cabinClass, baggageAllowance: null, segments: [], returnSegments: null,
    conditions: { refundable: false, changeable: false, changeBeforeDeparture: null },
    matchInput, rawSupplierPayload: null,
  };
}

it('returns personalized search results tied to their original IDs and falls back for guests', async () => {
  const search = fixture.get(FlightSearchOrchestratorService);
  const request = {
    offers: offers.map(searchOffer), searchHash: 'parity', cached: false,
    query: { origin: 'SFO', destination: 'JFK', departureDate: '2027-08-01', adults: 1 },
  };
  const matched = await search.orchestrateSearch({ ...request, userId: 'synthetic' });
  expect(matched.mode).toBe('MATCHED');
  expect(matched.meta.eligibleCount).toBe(2);
  expect(matched.results.map(({ offer, scoredOffer }) => [offer.id, scoredOffer.matchResult?.score]))
    .toEqual([['best', 93], ['other', 15], ['blocked', null]]);
  const guest = await search.orchestrateSearch(request);
  expect(guest.mode).toBe('RANKED');
  expect(guest.results.map(result => result.scoredOffer.matchResult)).toEqual([null, null, null]);
});
