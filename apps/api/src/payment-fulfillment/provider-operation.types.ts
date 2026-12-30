export type ProviderName = 'STRIPE' | 'DUFFEL';

export type ProviderOperationPurpose =
  | 'PAYMENT_INTENT_CREATE'
  | 'AUTHORIZATION'
  | 'ORDER_CREATE'
  | 'CAPTURE'
  | 'ORDER_CANCEL'
  | 'AUTHORIZATION_RELEASE'
  | 'REFUND'
  | 'RECONCILE';

export type NormalizedProviderOutcome =
  | 'CONFIRMED'
  | 'DEFINITIVE_FAILURE'
  | 'NONFINAL'
  | 'UNRESOLVED';

export type ProviderOperationRef = {
  id: string;
  workflowId: string;
  paymentId: string | null;
  provider: ProviderName;
  purpose: ProviderOperationPurpose;
  logicalSequence: number;
};

export type ProviderAttemptRef = {
  id: string;
  operationId: string;
  kind: 'DISPATCH' | 'RECONCILIATION';
  claimFence: bigint;
};

export type OutcomeRecordResult =
  | { kind: 'ADVANCED'; paymentEventId: bigint }
  | { kind: 'EVIDENCE_ONLY'; paymentEventId: bigint };

export type SafeProviderEvidence = {
  providerStatus: string | null;
  providerEventId: string | null;
  evidenceSource: 'HTTP_RESPONSE' | 'AUTHORITATIVE_READ' | 'WEBHOOK' | 'CANDIDATE_DISCOVERY';
  linkage: {
    bookingIntentMatched: boolean;
    offerMatched: boolean;
    passengerSetMatched: boolean;
    itineraryMatched: boolean;
  };
};

export interface RecordReadObservationOutcomeInput {
  attemptId: string;
  outcome: NormalizedProviderOutcome;
  eventType: string;
  providerObjectId: string | null;
  amount: number | null;
  currency: string | null;
  observedAt: Date;
  safeEvidence: SafeProviderEvidence | null;
}

export const READ_OBSERVATION_DISCRIMINATOR = 'read-observation:v1';
