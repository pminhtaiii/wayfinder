import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { computeFindingFingerprint } from './rules.mjs';

/**
 * Parses SARIF v2.1.0 output and extracts normalized findings.
 */
export function parseSarifResults(sarifData) {
  if (sarifData === null || sarifData === undefined) return [];

  let data = sarifData;
  if (typeof data === 'string') {
    data = JSON.parse(data);
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    Object.keys(data).length === 0
  ) {
    return [];
  }

  if (typeof data !== 'object' || data === null || !Array.isArray(data.runs)) {
    throw new Error('Invalid SARIF format: expected an object with a "runs" array');
  }

  const findings = [];

  for (const run of data.runs) {
    if (!Array.isArray(run?.results)) continue;

    const rulesMap = new Map();
    const driverRules = run?.tool?.driver?.rules;
    if (Array.isArray(driverRules)) {
      driverRules.forEach((r, idx) => {
        if (r?.id) rulesMap.set(r.id, r);
        rulesMap.set(idx, r);
      });
    }
    const extRules = run?.tool?.extensions;
    if (Array.isArray(extRules)) {
      for (const ext of extRules) {
        if (Array.isArray(ext?.rules)) {
          ext.rules.forEach((r) => {
            if (r?.id) rulesMap.set(r.id, r);
          });
        }
      }
    }

    for (const result of run.results) {
      const ruleId = result.ruleId || result.rule?.id || 'unknown-rule';
      const rule =
        (result.ruleIndex !== undefined ? rulesMap.get(result.ruleIndex) : null) ||
        rulesMap.get(ruleId) ||
        result.rule;

      const rawSec =
        result.properties?.['security-severity'] ??
        rule?.properties?.['security-severity'] ??
        result.properties?.severity ??
        rule?.properties?.severity ??
        rule?.defaultConfiguration?.level;

      let severity = 'MEDIUM';
      if (rawSec !== undefined && rawSec !== null && String(rawSec).trim() !== '') {
        const num = Number(rawSec);
        if (!isNaN(num)) {
          if (num >= 9.0) severity = 'CRITICAL';
          else if (num >= 7.0) severity = 'HIGH';
          else if (num >= 4.0) severity = 'MEDIUM';
          else severity = 'LOW';
        } else {
          severity = String(rawSec).toUpperCase();
        }
      } else {
        const level = result.level || 'warning';
        if (level === 'error') severity = 'ERROR';
        else if (level === 'warning') severity = 'WARNING';
        else if (level === 'note' || level === 'none') severity = 'LOW';
      }

      const location = result.locations?.[0]?.physicalLocation;
      const fileUri = location?.artifactLocation?.uri || 'unknown-file';
      const normalizedFile = fileUri.replaceAll('\\', '/').replace(/^\/+/, '');
      const startLine = location?.region?.startLine ?? 1;
      const endLine = location?.region?.endLine ?? startLine;
      const message =
        typeof result.message === 'string' ? result.message : result.message?.text || '';

      const rawFp =
        result.fingerprint ||
        result.fingerprints?.['matchBasedId/v1'] ||
        (result.fingerprints ? Object.values(result.fingerprints)[0] : null) ||
        result.partialFingerprints?.primaryLocationLineHash ||
        (result.partialFingerprints ? Object.values(result.partialFingerprints)[0] : null);

      const fingerprint =
        typeof rawFp === 'string' && rawFp.trim() !== ''
          ? rawFp.trim()
          : computeFindingFingerprint(ruleId, normalizedFile, startLine, message);

      findings.push({
        ruleId,
        level: result.level || 'warning',
        severity,
        file: normalizedFile,
        startLine,
        endLine,
        message,
        fingerprint,
        raw: result,
      });
    }
  }

  return findings;
}

export function writeFallbackSarif(sarifOutput, findings) {
  const sarifDir = dirname(sarifOutput);
  mkdirSync(sarifDir, { recursive: true });
  const sarifPayload = {
    version: '2.1.0',
    $schema:
      'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    runs: [
      {
        tool: {
          driver: {
            name: 'Semgrep',
            semanticVersion: '1.88.0',
            rules: [],
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === 'Critical' || f.severity === 'High' ? 'error' : 'warning',
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: f.line || 1 },
              },
            },
          ],
        })),
      },
    ],
  };
  writeFileSync(sarifOutput, JSON.stringify(sarifPayload, null, 2), 'utf8');
}
