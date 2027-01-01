import {
  airlineSet,
  CABIN_ADJACENCY_MAPPINGS,
  calcBaggageScore,
  calcScheduleScore,
  durationScore,
  hasPreferredAirline,
  normalizeAirlineCodes,
  priceScore,
  stopsScore,
} from './dimension-scoring';
import {
  BASE_WEIGHTS,
  calculateMedian,
  getCabinAdjacency,
  getPriceSensitivityMultiplier,
  round6,
} from './flight-match.policy';
import type {
  ActiveWeights,
  ConstraintViolation,
  FlightMatchInput,
  ScoringPreferences,
} from './flight-match.types';

const ELIGIBLE_RESULT = Object.freeze({
  eligible: true as const,
  violations: [] as const,
});

export function eligibilityFor(
  offer: FlightMatchInput,
  blacklistedAirlines: ReadonlySet<string>,
):
  | { readonly eligible: true; readonly violations: readonly [] }
  | { readonly eligible: false; readonly violations: readonly ConstraintViolation[] } {
  if (blacklistedAirlines.size === 0) {
    return ELIGIBLE_RESULT;
  }

  const carriers = normalizeAirlineCodes(offer.carrierCodes);
  let violations: Array<{
    constraint: 'BLACKLISTED_AIRLINE';
    explanation: {
      key: 'constraint.airline.blacklisted';
      params: { airline: string };
    };
  }> | undefined;

  for (let i = 0; i < carriers.length; i++) {
    const airline = carriers[i];
    if (blacklistedAirlines.has(airline)) {
      if (!violations) violations = [];
      violations.push({
        constraint: 'BLACKLISTED_AIRLINE' as const,
        explanation: {
          key: 'constraint.airline.blacklisted' as const,
          params: { airline },
        },
      });
    }
  }

  if (!violations || violations.length === 0) {
    return ELIGIBLE_RESULT;
  }

  return { eligible: false, violations };
}

type Metrics = { medianPrice: number; medianDuration: number; minStops: number };

export function eligiblePopulation(
  offers: readonly FlightMatchInput[],
  preferences: ScoringPreferences,
): {
  eligibilities: readonly ReturnType<typeof eligibilityFor>[];
  eligible: readonly FlightMatchInput[];
  metrics: Metrics;
} {
  const blacklist = airlineSet(preferences.blacklistedAirlines);
  const eligibilities = offers.map(offer => eligibilityFor(offer, blacklist));
  const eligible = offers.filter((_, i) => eligibilities[i].eligible);
  return { eligibilities, eligible, metrics: metricsFor(eligible) };
}

function metricsFor(eligible: readonly FlightMatchInput[]): Metrics {
  let minStops = Infinity;
  const prices: number[] = [];
  const durations: number[] = [];
  for (const offer of eligible) {
    prices.push(offer.price);
    durations.push(offer.duration);
    if (offer.stops < minStops) minStops = offer.stops;
  }
  return {
    medianPrice: calculateMedian(prices),
    medianDuration: calculateMedian(durations),
    minStops: minStops === Infinity ? 0 : minStops,
  };
}

export function weightsFor(
  eligible: readonly FlightMatchInput[],
  preferences: ScoringPreferences,
  preferredSet: ReadonlySet<string> = airlineSet(preferences.preferredAirlines),
  metrics: Metrics = metricsFor(eligible),
): ActiveWeights {
  if (eligible.length === 0) return { ...BASE_WEIGHTS };

  function varies(score: (offer: FlightMatchInput) => number): boolean {
    if (eligible.length === 1) return true;
    const first = score(eligible[0]);
    for (let i = 1; i < eligible.length; i++) {
      if (score(eligible[i]) !== first) return true;
    }
    return false;
  }

  const { medianPrice, medianDuration, minStops } = metrics;
  const multiplier = getPriceSensitivityMultiplier(preferences.priceSensitivity);
  const priceVaries = varies(o => priceScore((medianPrice - o.price) / Math.max(medianPrice, 0.01), multiplier));
  const stopsVary = varies(o => stopsScore(o.stops, preferences.maxStops ?? minStops));
  const durationVaries = varies(o => durationScore(o.duration, medianDuration));
  // Preserve all objective weights when no baseline dimension can break a tie.
  const tied = !priceVaries && !stopsVary && !durationVaries;
  const priceActive = tied || priceVaries;
  const stopsActive = tied || stopsVary;
  const durationActive = tied || durationVaries;

  const {
    preferredArrivalWindow: arrival,
    preferredDepartureWindow: departure,
    classPreference: cabin,
    requiresCheckedBaggage: baggage,
  } = preferences;
  const airlineActive = preferredSet.size > 0 &&
    varies(o => hasPreferredAirline(o.carrierCodes, preferredSet) ? 1 : 0.5);
  const arrivalActive = arrival != null && varies(o => round6(calcScheduleScore(o.outboundArrivalHour, arrival)));
  const departureActive = departure != null && varies(o => round6(calcScheduleScore(o.outboundDepartureHour, departure)));
  const cabinActive = cabin != null && cabin.trim() !== '' &&
    varies(o => CABIN_ADJACENCY_MAPPINGS[getCabinAdjacency(cabin, o.cabinClass)].subScore);
  const baggageActive = baggage != null && varies(o => calcBaggageScore(o.hasCheckedBaggage, baggage));

  const airlineWeight = airlineActive ? BASE_WEIGHTS.AIRLINE : 0;
  const arrivalWeight = arrivalActive ? BASE_WEIGHTS.ARRIVAL_SCHEDULE : 0;
  const cabinWeight = cabinActive ? BASE_WEIGHTS.CABIN : 0;
  const departureWeight = departureActive ? BASE_WEIGHTS.DEPARTURE_SCHEDULE : 0;
  const baggageWeight = baggageActive ? BASE_WEIGHTS.BAGGAGE : 0;

  const sumPersonalizedWeights =
    airlineWeight + arrivalWeight + cabinWeight + departureWeight + baggageWeight;

  const baselineTargetPool = round6(1.0 - sumPersonalizedWeights);

  let sumActiveBaselineBaseWeights = 0;
  if (priceActive) sumActiveBaselineBaseWeights += BASE_WEIGHTS.PRICE;
  if (stopsActive) sumActiveBaselineBaseWeights += BASE_WEIGHTS.STOPS;
  if (durationActive) sumActiveBaselineBaseWeights += BASE_WEIGHTS.DURATION;

  let priceWeight = priceActive
    ? round6((BASE_WEIGHTS.PRICE / sumActiveBaselineBaseWeights) * baselineTargetPool)
    : 0;
  let stopsWeight = stopsActive
    ? round6((BASE_WEIGHTS.STOPS / sumActiveBaselineBaseWeights) * baselineTargetPool)
    : 0;
  let durationWeight = durationActive
    ? round6((BASE_WEIGHTS.DURATION / sumActiveBaselineBaseWeights) * baselineTargetPool)
    : 0;

  const currentSum = round6(
    priceWeight +
    airlineWeight +
    arrivalWeight +
    stopsWeight +
    cabinWeight +
    departureWeight +
    baggageWeight +
    durationWeight,
  );
  const remainder = round6(1.0 - currentSum);

  if (remainder !== 0) {
    if (priceActive) {
      priceWeight = round6(priceWeight + remainder);
    } else if (stopsActive) {
      stopsWeight = round6(stopsWeight + remainder);
    } else if (durationActive) {
      durationWeight = round6(durationWeight + remainder);
    }
  }

  return {
    PRICE: priceWeight,
    AIRLINE: airlineWeight,
    ARRIVAL_SCHEDULE: arrivalWeight,
    STOPS: stopsWeight,
    CABIN: cabinWeight,
    DEPARTURE_SCHEDULE: departureWeight,
    BAGGAGE: baggageWeight,
    DURATION: durationWeight,
  };
}
