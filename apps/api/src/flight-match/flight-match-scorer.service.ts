import { Injectable } from '@nestjs/common';
import {
  BASE_WEIGHTS,
  calculateMedian,
  clamp,
  compareObjectiveTiers,
  getCabinAdjacency,
  getMatchLevel,
  getPriceSensitivityMultiplier,
  round6,
  roundHalfAwayFromZero,
  SCORING_POLICY_VERSION,
} from './flight-match.policy';
import type {
  ActiveWeights,
  ConstraintViolation,
  DimensionScore,
  FlightMatchInput,
  ScoredOffer,
  ScoringPreferences,
} from './flight-match.types';
import {
  EMPTY_SET,
  CABIN_ADJACENCY_MAPPINGS,
  DimensionScorer,
  normalizeAirlineCodes,
  hasPreferredAirline,
  calcScheduleScore,
  calcBaggageScore,
} from './dimension-scorer';

const EMPTY_BREAKDOWN: readonly [] = [];
const ELIGIBLE_RESULT = Object.freeze({
  eligible: true as const,
  violations: [] as const,
});

@Injectable()
export class FlightMatchScorerService extends DimensionScorer {
  checkEligibility(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    precomputedBlacklist?: ReadonlySet<string>,
  ):
    | { readonly eligible: true; readonly violations: readonly [] }
    | { readonly eligible: false; readonly violations: readonly ConstraintViolation[] } {
    const blacklistedAirlines =
      precomputedBlacklist ??
      (preferences.blacklistedAirlines && preferences.blacklistedAirlines.length > 0
        ? new Set(normalizeAirlineCodes(preferences.blacklistedAirlines))
        : EMPTY_SET);

    if (blacklistedAirlines.size === 0) {
      return ELIGIBLE_RESULT;
    }

    const carriers = normalizeAirlineCodes(offer.carrierCodes);
    let violations:
      | Array<{
          constraint: 'BLACKLISTED_AIRLINE';
          explanation: {
            key: 'constraint.airline.blacklisted';
            params: { airline: string };
          };
        }>
      | undefined;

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

  resolveWeights(
    offers: readonly FlightMatchInput[],
    preferences: ScoringPreferences,
    preFilteredEligibleOffers?: readonly FlightMatchInput[],
    precomputedPreferredSet?: ReadonlySet<string>,
    precomputedMetrics?: {
      medianPrice: number;
      medianDuration: number;
      minStops: number;
    },
  ): ActiveWeights {
    let eligibleOffers: readonly FlightMatchInput[];
    if (preFilteredEligibleOffers) {
      eligibleOffers = preFilteredEligibleOffers;
    } else {
      const filtered: FlightMatchInput[] = [];
      const blSet =
        preferences.blacklistedAirlines && preferences.blacklistedAirlines.length > 0
          ? new Set(normalizeAirlineCodes(preferences.blacklistedAirlines))
          : EMPTY_SET;
      for (let i = 0; i < offers.length; i++) {
        if (this.checkEligibility(offers[i], preferences, blSet).eligible) {
          filtered.push(offers[i]);
        }
      }
      eligibleOffers = filtered;
    }

    const nEligible = eligibleOffers.length;
    if (nEligible === 0) {
      return { ...BASE_WEIGHTS };
    }

    const preferredSet =
      precomputedPreferredSet ??
      (preferences.preferredAirlines && preferences.preferredAirlines.length > 0
        ? new Set(normalizeAirlineCodes(preferences.preferredAirlines))
        : EMPTY_SET);

    const applyZeroVariance = nEligible >= 2;

    let priceActive = true;
    let stopsActive = true;
    let durationActive = true;

    if (applyZeroVariance) {
      let medianPrice = precomputedMetrics?.medianPrice;
      let medianDuration = precomputedMetrics?.medianDuration;
      let minStops = precomputedMetrics?.minStops;

      if (medianPrice === undefined || medianDuration === undefined || minStops === undefined) {
        const prices: number[] = new Array(nEligible);
        const durations: number[] = new Array(nEligible);
        let minS = Infinity;
        for (let i = 0; i < nEligible; i++) {
          const o = eligibleOffers[i];
          prices[i] = o.price;
          durations[i] = o.duration;
          if (o.stops < minS) minS = o.stops;
        }
        if (medianPrice === undefined) medianPrice = calculateMedian(prices);
        if (medianDuration === undefined) medianDuration = calculateMedian(durations);
        if (minStops === undefined) minStops = minS === Infinity ? 0 : minS;
      }

      const priceMultiplier = getPriceSensitivityMultiplier(preferences.priceSensitivity);
      const priceDenom = Math.max(medianPrice, 0.01);
      const priceFactor = 0.5 * priceMultiplier;

      const firstPriceScore = round6(
        clamp(0.5 + priceFactor * ((medianPrice - eligibleOffers[0].price) / priceDenom), 0, 1),
      );
      let priceZeroVariance = true;
      for (let i = 1; i < nEligible; i++) {
        const score = round6(
          clamp(0.5 + priceFactor * ((medianPrice - eligibleOffers[i].price) / priceDenom), 0, 1),
        );
        if (score !== firstPriceScore) {
          priceZeroVariance = false;
          break;
        }
      }

      const maxStopsPref = preferences.maxStops;
      const hasMaxStops = maxStopsPref !== null && maxStopsPref !== undefined;
      const firstStops = eligibleOffers[0].stops;
      const firstStopsScore = hasMaxStops
        ? round6(
            firstStops <= (maxStopsPref as number)
              ? 1.0
              : clamp(1 - 0.5 * (firstStops - (maxStopsPref as number)), 0, 1),
          )
        : round6(clamp(1 - 0.5 * (firstStops - minStops), 0, 1));
      let stopsZeroVariance = true;
      for (let i = 1; i < nEligible; i++) {
        const stops = eligibleOffers[i].stops;
        const score = hasMaxStops
          ? round6(
              stops <= (maxStopsPref as number)
                ? 1.0
                : clamp(1 - 0.5 * (stops - (maxStopsPref as number)), 0, 1),
            )
          : round6(clamp(1 - 0.5 * (stops - minStops), 0, 1));
        if (score !== firstStopsScore) {
          stopsZeroVariance = false;
          break;
        }
      }

      const durDenom = Math.max(medianDuration, 1);
      const firstDurScore = round6(
        clamp(0.5 + 0.5 * ((medianDuration - eligibleOffers[0].duration) / durDenom), 0, 1),
      );
      let durationZeroVariance = true;
      for (let i = 1; i < nEligible; i++) {
        const score = round6(
          clamp(0.5 + 0.5 * ((medianDuration - eligibleOffers[i].duration) / durDenom), 0, 1),
        );
        if (score !== firstDurScore) {
          durationZeroVariance = false;
          break;
        }
      }

      const allBaselineZeroVariance =
        priceZeroVariance && stopsZeroVariance && durationZeroVariance;

      priceActive = allBaselineZeroVariance || !priceZeroVariance;
      stopsActive = allBaselineZeroVariance || !stopsZeroVariance;
      durationActive = allBaselineZeroVariance || !durationZeroVariance;
    }

    // Personalized dimensions
    let airlineActive = false;
    let arrivalActive = false;
    let cabinActive = false;
    let departureActive = false;
    let baggageActive = false;

    // AIRLINE
    if (preferredSet.size > 0) {
      if (!applyZeroVariance) {
        airlineActive = true;
      } else {
        const firstScore = hasPreferredAirline(eligibleOffers[0].carrierCodes, preferredSet)
          ? 1.0
          : 0.5;
        let zeroVar = true;
        for (let i = 1; i < nEligible; i++) {
          if (
            (hasPreferredAirline(eligibleOffers[i].carrierCodes, preferredSet) ? 1.0 : 0.5) !==
            firstScore
          ) {
            zeroVar = false;
            break;
          }
        }
        airlineActive = !zeroVar;
      }
    }

    // ARRIVAL_SCHEDULE
    const arrWindow = preferences.preferredArrivalWindow;
    if (arrWindow != null) {
      if (!applyZeroVariance) {
        arrivalActive = true;
      } else {
        const firstScore = calcScheduleScore(eligibleOffers[0].outboundArrivalHour, arrWindow);
        let zeroVar = true;
        for (let i = 1; i < nEligible; i++) {
          if (calcScheduleScore(eligibleOffers[i].outboundArrivalHour, arrWindow) !== firstScore) {
            zeroVar = false;
            break;
          }
        }
        arrivalActive = !zeroVar;
      }
    }

    // CABIN
    const classPref = preferences.classPreference;
    if (classPref != null && classPref.trim() !== '') {
      if (!applyZeroVariance) {
        cabinActive = true;
      } else {
        const firstScore =
          CABIN_ADJACENCY_MAPPINGS[getCabinAdjacency(classPref, eligibleOffers[0].cabinClass)]
            .subScore;
        let zeroVar = true;
        for (let i = 1; i < nEligible; i++) {
          if (
            CABIN_ADJACENCY_MAPPINGS[getCabinAdjacency(classPref, eligibleOffers[i].cabinClass)]
              .subScore !== firstScore
          ) {
            zeroVar = false;
            break;
          }
        }
        cabinActive = !zeroVar;
      }
    }

    // DEPARTURE_SCHEDULE
    const depWindow = preferences.preferredDepartureWindow;
    if (depWindow != null) {
      if (!applyZeroVariance) {
        departureActive = true;
      } else {
        const firstScore = calcScheduleScore(eligibleOffers[0].outboundDepartureHour, depWindow);
        let zeroVar = true;
        for (let i = 1; i < nEligible; i++) {
          if (
            calcScheduleScore(eligibleOffers[i].outboundDepartureHour, depWindow) !== firstScore
          ) {
            zeroVar = false;
            break;
          }
        }
        departureActive = !zeroVar;
      }
    }

    // BAGGAGE
    const bagReq = preferences.requiresCheckedBaggage;
    if (bagReq != null) {
      if (!applyZeroVariance) {
        baggageActive = true;
      } else {
        const firstScore = calcBaggageScore(eligibleOffers[0].hasCheckedBaggage, bagReq);
        let zeroVar = true;
        for (let i = 1; i < nEligible; i++) {
          if (calcBaggageScore(eligibleOffers[i].hasCheckedBaggage, bagReq) !== firstScore) {
            zeroVar = false;
            break;
          }
        }
        baggageActive = !zeroVar;
      }
    }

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

  scoreOffers(
    offers: readonly FlightMatchInput[],
    preferences: ScoringPreferences,
  ): readonly ScoredOffer[] {
    const numOffers = offers.length;
    type EvaluatedEligibility = ReturnType<FlightMatchScorerService['checkEligibility']>;
    const eligibilities: EvaluatedEligibility[] = new Array(numOffers);
    const eligiblePrices: number[] = [];
    const eligibleDurations: number[] = [];

    for (let i = 0; i < numOffers; i++) {
      const offer = offers[i];
      const eligibility = this.checkEligibility(offer, preferences);
      eligibilities[i] = eligibility;
      if (eligibility.eligible) {
        eligiblePrices.push(offer.price);
        eligibleDurations.push(offer.duration);
      }
    }

    const medianPrice = calculateMedian(eligiblePrices);
    const medianDuration = calculateMedian(eligibleDurations);
    const metadata = {
      scoringVersion: SCORING_POLICY_VERSION,
      activeWeights: BASE_WEIGHTS,
    };

    const scoredOffers: ScoredOffer[] = new Array(numOffers);
    for (let i = 0; i < numOffers; i++) {
      const offer = offers[i];
      const eligibility = eligibilities[i];
      if (!eligibility.eligible) {
        scoredOffers[i] = {
          offer,
          matchResult: {
            eligibility,
            score: null,
            matchLevel: null,
            breakdown: EMPTY_BREAKDOWN,
            metadata,
          },
        };
        continue;
      }

      const breakdown = [
        this.scorePrice(offer, medianPrice, preferences),
        this.scoreDuration(offer, medianDuration),
      ];
      const { score, matchLevel } = this.computeScoreResult(breakdown);

      scoredOffers[i] = {
        offer,
        matchResult: {
          eligibility: ELIGIBLE_RESULT,
          score,
          matchLevel,
          breakdown,
          metadata,
        },
      };
    }

    return scoredOffers;
  }

  scoreAll(
    offers: readonly FlightMatchInput[],
    preferences: ScoringPreferences,
  ): readonly ScoredOffer[] {
    const numOffers = offers.length;
    const blacklistedSet =
      preferences.blacklistedAirlines && preferences.blacklistedAirlines.length > 0
        ? new Set(normalizeAirlineCodes(preferences.blacklistedAirlines))
        : EMPTY_SET;

    type EvaluatedEligibility = ReturnType<FlightMatchScorerService['checkEligibility']>;
    const eligibilities: EvaluatedEligibility[] = new Array(numOffers);
    const eligibleOffers: FlightMatchInput[] = [];
    const prices: number[] = [];
    const durations: number[] = [];
    let minStops = Infinity;

    for (let i = 0; i < numOffers; i++) {
      const offer = offers[i];
      const eligibility = this.checkEligibility(offer, preferences, blacklistedSet);
      eligibilities[i] = eligibility;
      if (eligibility.eligible) {
        eligibleOffers.push(offer);
        prices.push(offer.price);
        durations.push(offer.duration);
        if (offer.stops < minStops) {
          minStops = offer.stops;
        }
      }
    }
    if (minStops === Infinity) {
      minStops = 0;
    }

    const preferredSet =
      preferences.preferredAirlines && preferences.preferredAirlines.length > 0
        ? new Set(normalizeAirlineCodes(preferences.preferredAirlines))
        : EMPTY_SET;

    const medianPrice = calculateMedian(prices);
    const medianDuration = calculateMedian(durations);
    const metrics = { medianPrice, medianDuration, minStops };

    const activeWeights = this.resolveWeights(
      offers,
      preferences,
      eligibleOffers,
      preferredSet,
      metrics,
    );

    const metadata = {
      scoringVersion: SCORING_POLICY_VERSION,
      activeWeights,
    };

    const priceMultiplier = getPriceSensitivityMultiplier(preferences.priceSensitivity);
    const scoredOffers: ScoredOffer[] = new Array(numOffers);

    for (let i = 0; i < numOffers; i++) {
      const offer = offers[i];
      const eligibility = eligibilities[i];
      if (!eligibility.eligible) {
        scoredOffers[i] = {
          offer,
          matchResult: {
            eligibility,
            score: null,
            matchLevel: null,
            breakdown: EMPTY_BREAKDOWN,
            metadata,
          },
        };
        continue;
      }

      const scorePrice = this.scorePrice(
        offer,
        medianPrice,
        preferences,
        activeWeights.PRICE,
        priceMultiplier,
      );
      const scoreAirline = this.scoreAirline(
        offer,
        preferences,
        activeWeights.AIRLINE,
        preferredSet,
      );
      const scoreArrivalSchedule = this.scoreArrivalSchedule(
        offer,
        preferences,
        activeWeights.ARRIVAL_SCHEDULE,
      );
      const scoreStops = this.scoreStops(offer, preferences, minStops, activeWeights.STOPS);
      const scoreCabin = this.scoreCabin(offer, preferences, activeWeights.CABIN);
      const scoreDepartureSchedule = this.scoreDepartureSchedule(
        offer,
        preferences,
        activeWeights.DEPARTURE_SCHEDULE,
      );
      const scoreBaggage = this.scoreBaggage(offer, preferences, activeWeights.BAGGAGE);
      const scoreDuration = this.scoreDuration(offer, medianDuration, activeWeights.DURATION);

      const breakdown: readonly DimensionScore[] = [
        scorePrice,
        scoreAirline,
        scoreArrivalSchedule,
        scoreStops,
        scoreCabin,
        scoreDepartureSchedule,
        scoreBaggage,
        scoreDuration,
      ];

      const sum =
        scorePrice.contribution +
        scoreAirline.contribution +
        scoreArrivalSchedule.contribution +
        scoreStops.contribution +
        scoreCabin.contribution +
        scoreDepartureSchedule.contribution +
        scoreBaggage.contribution +
        scoreDuration.contribution;
      const score = clamp(roundHalfAwayFromZero(round6(sum * 100)), 0, 100);
      const matchLevel = getMatchLevel(score);

      scoredOffers[i] = {
        offer,
        matchResult: {
          eligibility: ELIGIBLE_RESULT,
          score,
          matchLevel,
          breakdown,
          metadata,
        },
      };
    }

    scoredOffers.sort((a, b) => {
      const aEligible = a.matchResult.eligibility.eligible;
      const bEligible = b.matchResult.eligibility.eligible;

      if (aEligible !== bEligible) {
        return aEligible ? -1 : 1;
      }

      if (!aEligible && !bEligible) {
        return a.offer.originalIndex - b.offer.originalIndex;
      }

      const aScore = a.matchResult.score ?? 0;
      const bScore = b.matchResult.score ?? 0;
      if (aScore !== bScore) {
        return bScore - aScore;
      }

      return compareObjectiveTiers(a.offer, b.offer);
    });

    return scoredOffers;
  }
}
