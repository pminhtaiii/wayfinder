// The browser inventory is deliberately independent of test discovery. A provider
// fault in the simulator alone is insufficient evidence of a completed journey.
const matrix = {
  A01: ['confirmed'],
  A02: ['supplier-rejected'],
  A03: ['no-create-lost', 'created-lost'],
  A04: ['zero', 'linked', 'multiple', 'unlinked'],
  A05: ['confirmed', 'failed', 'committed-lost', 'uncommitted-lost', 'processing'],
  A06: ['cancelled', 'unknown', 'rejected'],
  A07: ['release-unknown', 'refund-unknown', 'late-release', 'late-refund'],
  A08: ['short-authorization', 'expired', 'late-order'],
  A09: [
    'double-submit',
    'expired-key',
    'duplicate',
    'delayed',
    'out-of-order',
    'bad-signature',
    'stale-signature',
  ],
  A10: ['prepared-restart', 'sent-restart'],
  A11: ['takeover-late-response'],
  A12: ['operator-race', 'resolved-noop'],
  A13: ['backoff', 'escalation', 'early-expiry'],
  A14: ['late-resolution', 'still-unknown'],
  A15: ['forbidden', 'unsupported-actions'],
  A17: ['disabled', 'enabled', 'rollback-held', 'rollback-events', 'rollback-retry'],
  A18: ['isolation', 'production-exclusion', 'missing-services'],
  A21: ['declined', 'cross-key', 'expired-key', 'lost-intent', 'prepared', 'late-authorization'],
};

export const requiredVariants = Object.freeze(
  Object.entries(matrix).flatMap(([id, modes]) => modes.map((mode) => id + '.' + mode)),
);

const exactKeys = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

export function verifyEvidence(run, evidence, exit) {
  if (
    exit !== 0 ||
    !run ||
    !exactKeys(evidence, ['run', 'cleanup', 'cases']) ||
    evidence.run !== run ||
    evidence.cleanup !== 'complete' ||
    !Array.isArray(evidence.cases)
  )
    throw Error('Invalid controlled run or teardown');

  const missing = new Set(requiredVariants);
  for (const entry of evidence.cases) {
    if (
      !exactKeys(entry, ['variant', 'status', 'retry']) ||
      entry.retry !== 0 ||
      entry.status !== 'passed' ||
      !missing.delete(entry.variant)
    ) {
      // Never echo arbitrary reporter input into CI logs.
      throw Error('Invalid controlled browser result');
    }
  }
  if (missing.size) throw Error('Invalid controlled selection, missing ' + [...missing].join(', '));
  return requiredVariants.length;
}
