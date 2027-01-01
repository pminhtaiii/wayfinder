import { Injectable } from '@nestjs/common';

import { airlineSet, DimensionScoring } from './dimension-scoring';
import { eligibilityFor, eligiblePopulation, weightsFor } from './eligible-offers';
import {
  BASE_WEIGHTS,
  compareObjectiveTiers,
  getPriceSensitivityMultiplier,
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

const EMPTY_BREAKDOWN: readonly [] = [];

@Injectable()
export class FlightMatchScorerService extends DimensionScoring {
  checkEligibility(
    offer: FlightMatchInput,
    preferences: ScoringPreferences,
    precomputedBlacklist?: ReadonlySet<string>,
  ):
    | { readonly eligible: true; readonly violations: readonly [] }
    | { readonly eligible: false; readonly violations: readonly ConstraintViolation[] } {
    return eligibilityFor(offer, precomputedBlacklist ?? airlineSet(preferences.blacklistedAirlines));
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
    if (preFilteredEligibleOffers) {
      return weightsFor(preFilteredEligibleOffers, preferences, precomputedPreferredSet, precomputedMetrics);
    }
    const { eligible, metrics } = eligiblePopulation(offers, preferences);
    return weightsFor(eligible, preferences, precomputedPreferredSet, precomputedMetrics ?? metrics);
  }

  scoreOffers(
    offers: readonly FlightMatchInput[],
    preferences: ScoringPreferences,
  ): readonly ScoredOffer[] {
    const { eligibilities, metrics } = eligiblePopulation(offers, preferences);
    return this.evaluate(offers, eligibilities, BASE_WEIGHTS, offer => [
      this.scorePrice(offer, metrics.medianPrice, preferences),
      this.scoreDuration(offer, metrics.medianDuration),
    ]);
  }

  scoreAll(
    offers: readonly FlightMatchInput[],
    preferences: ScoringPreferences,
  ): readonly ScoredOffer[] {
    const { eligibilities, eligible, metrics } = eligiblePopulation(offers, preferences);
    const preferredSet = airlineSet(preferences.preferredAirlines);
    const weights = weightsFor(eligible, preferences, preferredSet, metrics);
    const multiplier = getPriceSensitivityMultiplier(preferences.priceSensitivity);
    const scoredOffers = this.evaluate(offers, eligibilities, weights, offer => [
      this.scorePrice(offer, metrics.medianPrice, preferences, weights.PRICE, multiplier),
      this.scoreAirline(offer, preferences, weights.AIRLINE, preferredSet),
      this.scoreArrivalSchedule(offer, preferences, weights.ARRIVAL_SCHEDULE),
      this.scoreStops(offer, preferences, metrics.minStops, weights.STOPS),
      this.scoreCabin(offer, preferences, weights.CABIN),
      this.scoreDepartureSchedule(offer, preferences, weights.DEPARTURE_SCHEDULE),
      this.scoreBaggage(offer, preferences, weights.BAGGAGE),
      this.scoreDuration(offer, metrics.medianDuration, weights.DURATION),
    ]);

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

  private evaluate(
    offers: readonly FlightMatchInput[],
    eligibilities: readonly ReturnType<typeof eligibilityFor>[],
    activeWeights: ActiveWeights,
    dimensions: (offer: FlightMatchInput) => readonly DimensionScore[],
  ): ScoredOffer[] {
    const metadata = { scoringVersion: SCORING_POLICY_VERSION, activeWeights };
    return offers.map((offer, i): ScoredOffer => {
      const eligibility = eligibilities[i];
      if (!eligibility.eligible) {
        return {
          offer,
          matchResult: { eligibility, score: null, matchLevel: null, breakdown: EMPTY_BREAKDOWN, metadata },
        };
      }

      const breakdown = dimensions(offer);
      const { score, matchLevel } = this.computeScoreResult(breakdown);
      return { offer, matchResult: { eligibility, score, matchLevel, breakdown, metadata } };
    });
  }
}
