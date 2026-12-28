import { createHash } from 'node:crypto';

export const DEFAULT_STANDARD_RULESETS = [
  'p/default',
  'p/owasp-top-ten',
  'p/security-audit',
  'p/secrets',
];

export const SUPPORTED_STANDARD_RULESETS = new Set([
  'p/default',
  'p/owasp-top-ten',
  'p/security-audit',
  'p/secrets',
]);

/**
 * Computes deterministic finding fingerprint.
 */
export function computeFindingFingerprint(ruleId, file, line, message = '') {
  const normFile = String(file || '').replaceAll('\\', '/');
  return createHash('sha256')
    .update(`${ruleId || ''}:${normFile}:${line || 1}:${message || ''}`)
    .digest('hex');
}
