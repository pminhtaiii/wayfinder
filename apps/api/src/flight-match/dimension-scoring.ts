import {
  BASE_WEIGHTS,
  clamp,
  determineSignal,
  formatHour,
  getCabinAdjacency,
  getMatchLevel,
  getPriceSensitivityMultiplier,
  type HourWindow,
  hourDistanceToWindow,
  isHourInWindow,
  round6,
  roundHalfAwayFromZero,
  SCHEDULE_SHOULDER_HOURS,
} from './flight-match.policy';
import type {
  DimensionScore,
  FlightMatchInput,
  MatchLevel,
  ScoringPreferences,
} from './flight-match.types';

const AIRLINE_CODE_PATTERN = /^[A-Z0-9]{2,3}$/;
const NORMALIZED_AIRLINE_CODES = new WeakMap<readonly unknown[], readonly string[]>();
const EMPTY_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_OBJECT: Readonly<Record<string, unknown>> = Object.freeze({});

type MedianComparison = 'below' | 'at' | 'above';
type PriceMedianExplanationKey =
  | 'match.price.below_median'
  | 'match.price.at_median'
  | 'match.price.above_median';
type DurationMedianExplanationKey =
  | 'match.duration.below_median'
  | 'match.duration.at_median'
  | 'match.duration.above_median';

const MEDIAN_EXPLANATION_KEYS: Readonly<{
  PRICE: Readonly<Record<MedianComparison, PriceMedianExplanationKey>>;
  DURATION: Readonly<Record<MedianComparison, DurationMedianExplanationKey>>;
}> = {
  PRICE: {
    below: 'match.price.below_median',
    at: 'match.price.at_median',
    above: 'match.price.above_median',
  },
  DURATION: {
    below: 'match.duration.below_median',
    at: 'match.duration.at_median',
    above: 'match.duration.above_median',
  },
};

export const CABIN_ADJACENCY_MAPPINGS = {
  exact: { subScore: 1.0, key: 'match.cabin.exact' as const },
  adjacent: { subScore: 0.5, key: 'match.cabin.adjacent' as const },
  mismatch: { subScore: 0.0, key: 'match.cabin.mismatch' as const },
} as const;

const SCHEDULE_CONFIG = {
  DEPARTURE_SCHEDULE: {
    weight: BASE_WEIGHTS.DEPARTURE_SCHEDULE,
    inWindowKey: 'match.departure.in_window' as const,
    nearWindowKey: 'match.departure.near_window' as const,
    outsideWindowKey: 'match.departure.outside_window' as const,
  },
  ARRIVAL_SCHEDULE: {
    weight: BASE_WEIGHTS.ARRIVAL_SCHEDULE,
    inWindowKey: 'match.arrival.in_window' as const,
    nearWindowKey: 'match.arrival.near_window' as const,
    outsideWindowKey: 'match.arrival.outside_window' as const,
  },
} as const;

export function airlineSet(codes?: readonly string[]): ReadonlySet<string> {
  return codes?.length ? new Set(normalizeAirlineCodes(codes)) : EMPTY_SET;
}

export function priceScore(diffRatio: number, multiplier: number): number {
  return round6(clamp(0.5 + 0.5 * multiplier * diffRatio, 0, 1));
}

export function durationScore(duration: number, median: number): number {
  return round6(clamp(0.5 + 0.5 * ((median - duration) / Math.max(median, 1)), 0, 1));
}

export function stopsScore(stops: number, target: number): number {
  return round6(clamp(1 - 0.5 * (stops - target), 0, 1));
}

export abstract class DimensionScoring {
  computeContribution(subScore: number, effectiveWeight: number): number {
    return round6(subScore * effectiveWeight);
  }

  computeFinalScore(breakdown: readonly DimensionScore[]): number {
    let sum = 0;
    for (let i = 0; i < breakdown.length; i++) {
      sum += breakdown[i].contribution;
    }
    return clamp(roundHalfAwayFromZero(round6(sum * 100)), 0, 100);
  }

  getMatchLevel(score: number): MatchLevel {
    return getMatchLevel(score);
  }

  computeScoreResult(breakdown: readonly DimensionScore[]): {
    score: number;
    matchLevel: MatchLevel;
  } {
    const score = this.computeFinalScore(breakdown);
    return {
      score,
      matchLevel: this.getMatchLevel(score),
    };
  }

  scorePrice(
    offer: FlightMatchInput,
    medianPrice: number,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.PRICE,
    precomputedMultiplier?: number,
  ): DimensionScore {
    const mult = precomputedMultiplier ?? getPriceSensitivityMultiplier(preferences.priceSensitivity);
    const denom = Math.max(medianPrice, 0.01);
    const diffRatio = (medianPrice - offer.price) / denom;
    const score = priceScore(diffRatio, mult);

    return {
      dimension: 'PRICE',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: determineSignal(score),
      explanation: {
        key: getComparisonExplanationKey('PRICE', offer.price, medianPrice),
        params: {
          percentDiff: round6(diffRatio * 100) || 0,
        },
      },
    };
  }

  scoreStops(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    minStops: number,
    effectiveWeight: number = BASE_WEIGHTS.STOPS,
  ): DimensionScore {
    if (preferences.maxStops !== null && preferences.maxStops !== undefined) {
      const maxStops = preferences.maxStops;
      const score = stopsScore(offer.stops, maxStops);
      const explanation =
        offer.stops <= maxStops
          ? {
              key: 'match.stops.within_preference' as const,
              params: { stops: offer.stops, maxStops },
            }
          : {
              key: 'match.stops.exceeds_preference' as const,
              params: { stops: offer.stops, maxStops },
            };

      return {
        dimension: 'STOPS',
        score,
        weight: effectiveWeight,
        contribution: this.computeContribution(score, effectiveWeight),
        signal: determineSignal(score),
        explanation,
      };
    }

    const score = stopsScore(offer.stops, minStops);

    return {
      dimension: 'STOPS',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: determineSignal(score),
      explanation: {
        key: 'match.stops.relative',
        params: { stops: offer.stops, minStops },
      },
    };
  }

  scoreAirline(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.AIRLINE,
    precomputedPreferredSet?: ReadonlySet<string>,
  ): DimensionScore {
    const preferredSet = precomputedPreferredSet ?? airlineSet(preferences.preferredAirlines);
    if (preferredSet.size > 0) {
      const offerCarriers = normalizeAirlineCodes(offer.carrierCodes ?? []);
      for (let i = 0; i < offerCarriers.length; i++) {
        const carrier = offerCarriers[i];
        if (preferredSet.has(carrier)) {
          const score = 1.0;
          return {
            dimension: 'AIRLINE',
            score,
            weight: effectiveWeight,
            contribution: this.computeContribution(score, effectiveWeight),
            signal: 'POSITIVE',
            explanation: {
              key: 'match.airline.preferred',
              params: { airline: carrier },
            },
          };
        }
      }
    }

    const score = 0.5;
    return {
      dimension: 'AIRLINE',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: 'NEUTRAL',
      explanation: {
        key: 'match.airline.neutral',
        params: EMPTY_OBJECT,
      },
    };
  }

  scoreCabin(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.CABIN,
  ): DimensionScore {
    const adjacency = getCabinAdjacency(preferences.classPreference ?? '', offer.cabinClass);
    const { subScore, key: explanationKey } = CABIN_ADJACENCY_MAPPINGS[adjacency];
    const score = subScore;

    return {
      dimension: 'CABIN',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: score === 1.0 ? 'POSITIVE' : score === 0.5 ? 'NEUTRAL' : 'NEGATIVE',
      explanation: {
        key: explanationKey,
        params: {
          expected: preferences.classPreference ?? undefined,
          actual: offer.cabinClass,
        },
      },
    };
  }

  scoreDepartureSchedule(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.DEPARTURE_SCHEDULE,
  ): DimensionScore {
    return this.scoreScheduleWindow(
      'DEPARTURE_SCHEDULE',
      offer.outboundDepartureHour,
      preferences.preferredDepartureWindow,
      effectiveWeight,
    );
  }

  scoreArrivalSchedule(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.ARRIVAL_SCHEDULE,
  ): DimensionScore {
    return this.scoreScheduleWindow(
      'ARRIVAL_SCHEDULE',
      offer.outboundArrivalHour,
      preferences.preferredArrivalWindow,
      effectiveWeight,
    );
  }

  scoreBaggage(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    effectiveWeight: number = BASE_WEIGHTS.BAGGAGE,
  ): DimensionScore {
    let explanationKey:
      | 'match.baggage.checked_included'
      | 'match.baggage.checked_missing'
      | 'match.baggage.not_required';
    let params: { checkedBags: number; required: boolean };

    if (preferences.requiresCheckedBaggage === true) {
      const hasBags = offer.hasCheckedBaggage === true;
      explanationKey = hasBags
        ? 'match.baggage.checked_included'
        : 'match.baggage.checked_missing';
      params = { checkedBags: hasBags ? 1 : 0, required: true };
    } else {
      explanationKey = 'match.baggage.not_required';
      params = { checkedBags: offer.hasCheckedBaggage ? 1 : 0, required: false };
    }

    const score = calcBaggageScore(offer.hasCheckedBaggage, preferences.requiresCheckedBaggage);
    return {
      dimension: 'BAGGAGE',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: score === 1.0 ? 'POSITIVE' : score === 0.5 ? 'NEUTRAL' : 'NEGATIVE',
      explanation: {
        key: explanationKey,
        params,
      },
    };
  }

  private scoreScheduleWindow(
    dimension: 'DEPARTURE_SCHEDULE' | 'ARRIVAL_SCHEDULE',
    hour: number,
    window: Readonly<{ start: number; end: number }> | null | undefined,
    effectiveWeight: number = SCHEDULE_CONFIG[dimension].weight,
  ): DimensionScore {
    const config = SCHEDULE_CONFIG[dimension];
    const formattedTime = formatHour(hour);

    if (!window) {
      const score = 0.5;
      return {
        dimension,
        score,
        weight: effectiveWeight,
        contribution: this.computeContribution(score, effectiveWeight),
        signal: 'NEUTRAL',
        explanation: {
          key: config.nearWindowKey,
          params: { time: formattedTime },
        },
      };
    }

    let subScore: number;
    let explanationKey:
      | typeof config.inWindowKey
      | typeof config.nearWindowKey
      | typeof config.outsideWindowKey;

    if (isHourInWindow(hour, window)) {
      subScore = 1.0;
      explanationKey = config.inWindowKey;
    } else {
      subScore = calcScheduleScore(hour, window);
      explanationKey = subScore >= 0.5 ? config.nearWindowKey : config.outsideWindowKey;
    }

    const score = round6(subScore);
    return {
      dimension,
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: determineSignal(score),
      explanation: {
        key: explanationKey,
        params: {
          time: formattedTime,
          windowStart: window.start,
          windowEnd: window.end,
        },
      },
    };
  }

  scoreDuration(
    offer: FlightMatchInput,
    medianDuration: number,
    effectiveWeight: number = BASE_WEIGHTS.DURATION,
  ): DimensionScore {
    const score = durationScore(offer.duration, medianDuration);

    return {
      dimension: 'DURATION',
      score,
      weight: effectiveWeight,
      contribution: this.computeContribution(score, effectiveWeight),
      signal: determineSignal(score),
      explanation: {
        key: getComparisonExplanationKey('DURATION', offer.duration, medianDuration),
        params: EMPTY_OBJECT,
      },
    };
  }
}

export function normalizeAirlineCodes(codes: readonly unknown[]): readonly string[] {
  if (!codes || codes.length === 0) {
    return [];
  }

  const cached = NORMALIZED_AIRLINE_CODES.get(codes);
  if (cached) {
    return cached;
  }

  const len = codes.length;
  if (len === 1 && typeof codes[0] === 'string') {
    const normalizedCode = codes[0].trim().toUpperCase();
    const normalizedCodes = AIRLINE_CODE_PATTERN.test(normalizedCode) ? [normalizedCode] : [];
    NORMALIZED_AIRLINE_CODES.set(codes, normalizedCodes);
    return normalizedCodes;
  }

  const result: string[] = [];
  for (let i = 0; i < len; i++) {
    const code = codes[i];
    if (typeof code !== 'string') {
      continue;
    }

    const normalizedCode = code.trim().toUpperCase();
    if (AIRLINE_CODE_PATTERN.test(normalizedCode)) {
      if (!result.includes(normalizedCode)) {
        result.push(normalizedCode);
      }
    }
  }

  NORMALIZED_AIRLINE_CODES.set(codes, result);
  return result;
}

export function hasPreferredAirline(
  carrierCodes: readonly unknown[] | undefined,
  preferredSet: ReadonlySet<string>,
): boolean {
  if (!carrierCodes || carrierCodes.length === 0 || preferredSet.size === 0) return false;
  const normalized = normalizeAirlineCodes(carrierCodes);
  for (let i = 0; i < normalized.length; i++) {
    if (preferredSet.has(normalized[i])) return true;
  }
  return false;
}

export function calcScheduleScore(hour: number, window: HourWindow): number {
  if (isHourInWindow(hour, window)) return 1.0;
  const dist = hourDistanceToWindow(hour, window);
  return clamp(1 - dist / SCHEDULE_SHOULDER_HOURS, 0, 1);
}

export function calcBaggageScore(
  hasCheckedBaggage: boolean | null | undefined,
  req: boolean | null | undefined,
): number {
  if (req === true) return hasCheckedBaggage === true ? 1.0 : 0.0;
  if (req === false) return 1.0;
  return 0.5;
}

function getComparisonExplanationKey(
  dimension: 'PRICE' | 'DURATION',
  value: number,
  median: number,
):
  | PriceMedianExplanationKey
  | DurationMedianExplanationKey {
  const comparison: MedianComparison = value < median ? 'below' : value > median ? 'above' : 'at';
  return MEDIAN_EXPLANATION_KEYS[dimension][comparison];
}
