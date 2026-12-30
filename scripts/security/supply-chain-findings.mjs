import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText } from './write-report.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const defaultRepoRoot = resolve(__dirname, '..', '..');
export const PIP_MAX_ADVISORY_AGE_HOURS = 24;
export function emptyCounts() {
  return {
    Critical: 0,
    High: 0,
    Medium: 0,
    Low: 0,
    Informational: 0,
  };
}

export function makeCounts(findings = []) {
  const counts = emptyCounts();
  for (const finding of findings) {
    if (finding && Object.hasOwn(counts, finding.severity)) counts[finding.severity] += 1;
  }
  return counts;
}

export function parseJson(raw, label) {
  if (raw && typeof raw === 'object') return { value: raw, error: null };
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { value: null, error: `[${label} Parse Error] Scanner returned no JSON evidence` };
  }

  const text = raw.trim();
  try {
    return { value: JSON.parse(text), error: null };
  } catch {
    // Scanner loggers sometimes prefix a JSON report. Only parse a bounded JSON
    // slice; no raw scanner output is ever copied into the resulting report.
    const starts = [text.indexOf('['), text.indexOf('{')]
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    const start = starts[0];
    const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
    if (start >= 0 && end > start) {
      try {
        return { value: JSON.parse(text.slice(start, end + 1)), error: null };
      } catch {
        // Fall through to the safe generic error below.
      }
    }
    return {
      value: null,
      error: `[${label} Parse Error] Scanner returned malformed JSON evidence`,
    };
  }
}

export function isoTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function safeNow(nowFn) {
  return (
    isoTimestamp(typeof nowFn === 'function' ? nowFn() : new Date()) || new Date().toISOString()
  );
}

export function normalizeSeverity(value, fallback = 'Informational') {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 9) return 'Critical';
    if (value >= 7) return 'High';
    if (value >= 4) return 'Medium';
    if (value > 0) return 'Low';
    return 'Informational';
  }

  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (normalized.includes('critical') || normalized === 'crit') return 'Critical';
  if (normalized.includes('high') || normalized === 'error') return 'High';
  if (normalized.includes('moderate') || normalized.includes('medium') || normalized === 'warning')
    return 'Medium';
  if (normalized.includes('low')) return 'Low';
  if (normalized.includes('info')) return 'Informational';
  return fallback;
}

function safeText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const text = redactSensitiveText(String(value));
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

function safeFile(value, fallback = 'unknown-file') {
  const text = safeText(value, fallback).replaceAll('\\', '/');
  return text || fallback;
}

function safeLine(value) {
  const line = Number(value);
  return Number.isInteger(line) && line > 0 ? line : 1;
}

function fingerprintFor(scanner, id, file, line, message) {
  return createHash('sha256').update(`${scanner}|${id}|${file}|${line}|${message}`).digest('hex');
}

export function normalizedFinding({ scanner, id, severity, file, line, message }) {
  const ruleId = safeText(id, 'unknown-rule');
  const normalizedFile = safeFile(file);
  const normalizedLine = safeLine(line);
  const normalizedMessage = safeText(message, `${scanner} finding`);
  return {
    id: ruleId,
    ruleId,
    scanner,
    severity: normalizeSeverity(severity),
    file: normalizedFile,
    line: normalizedLine,
    message: normalizedMessage,
    fingerprint: fingerprintFor(scanner, ruleId, normalizedFile, normalizedLine, normalizedMessage),
  };
}

export function advisoryTimestampFrom(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [
    value.advisoryDatabaseTimestamp,
    value.advisory_database_timestamp,
    value.databaseTimestamp,
    value.database_timestamp,
    value.auditTimestamp,
    value.audit_timestamp,
    value.generatedAt,
    value.generated_at,
    value.metadata?.advisoryDatabaseTimestamp,
    value.metadata?.advisory_database_timestamp,
    value.metadata?.databaseTimestamp,
    value.metadata?.database_timestamp,
    value.metadata?.auditTimestamp,
    value.metadata?.audit_timestamp,
  ];
  for (const candidate of candidates) {
    const timestamp = isoTimestamp(candidate);
    if (timestamp) return timestamp;
  }
  return null;
}

export function freshnessRecord({
  source,
  mode,
  checkedAt,
  maxAdvisoryAgeHours,
  advisoryDatabaseTimestamp,
  advisoryQueriedAt,
  advisoryTimestampKind,
  advisoryTimestampEvidence,
  usedOfflineCache,
}) {
  const freshness = {
    source,
    mode,
    checkedAt,
    usedOfflineCache: usedOfflineCache === true,
  };
  if (maxAdvisoryAgeHours !== undefined) freshness.maxAdvisoryAgeHours = maxAdvisoryAgeHours;
  if (advisoryDatabaseTimestamp) freshness.advisoryDatabaseTimestamp = advisoryDatabaseTimestamp;
  if (advisoryQueriedAt) freshness.advisoryQueriedAt = advisoryQueriedAt;
  if (advisoryTimestampKind) freshness.advisoryTimestampKind = advisoryTimestampKind;
  if (advisoryTimestampEvidence) freshness.advisoryTimestampEvidence = advisoryTimestampEvidence;
  return freshness;
}

export function normalisePipAudit(raw, options = {}) {
  const parsed = parseJson(raw, 'pip-audit');
  if (parsed.error) {
    return {
      valid: false,
      counts: emptyCounts(),
      findings: [],
      errors: [parsed.error],
      freshness: null,
    };
  }
  const data = parsed.value;
  const dependencies = Array.isArray(data)
    ? data
    : data && Array.isArray(data.dependencies)
      ? data.dependencies
      : null;
  if (!dependencies) {
    return {
      valid: false,
      counts: emptyCounts(),
      findings: [],
      errors: ['[pip-audit Parse Error] Expected a dependencies array'],
      freshness: null,
    };
  }

  const findings = [];
  for (const dependency of dependencies) {
    if (!dependency || typeof dependency !== 'object') continue;
    const vulnerabilities = Array.isArray(dependency.vulns)
      ? dependency.vulns
      : Array.isArray(dependency.vulnerabilities)
        ? dependency.vulnerabilities
        : [];
    for (const vulnerability of vulnerabilities) {
      if (!vulnerability || typeof vulnerability !== 'object') continue;
      const id =
        vulnerability.id ||
        vulnerability.aliases?.[0] ||
        `pip-audit:${dependency.name || 'unknown'}`;
      const description =
        vulnerability.description ||
        `Known vulnerability in ${dependency.name || 'Python dependency'}`;
      findings.push(
        normalizedFinding({
          scanner: 'pip-audit',
          id,
          severity: vulnerability.severity ?? vulnerability.cvss,
          fallback: 'High',
          file: 'apps/agent/pyproject.toml',
          line: 1,
          message: `${dependency.name || 'Python dependency'}: ${description}`,
        }),
      );
      findings[findings.length - 1].severity = normalizeSeverity(
        vulnerability.severity ?? vulnerability.cvss,
        'High',
      );
    }
  }

  const advisoryDatabaseTimestamp =
    advisoryTimestampFrom(data) || isoTimestamp(options.advisoryDatabaseTimestamp);
  const freshness = freshnessRecord({
    source: 'PyPI advisory database via pip-audit',
    mode: data?.freshness?.mode || 'live',
    checkedAt: options.checkedAt,
    maxAdvisoryAgeHours: PIP_MAX_ADVISORY_AGE_HOURS,
    advisoryDatabaseTimestamp,
    advisoryQueriedAt: options.advisoryQueriedAt,
    advisoryTimestampKind: options.advisoryTimestampKind,
    advisoryTimestampEvidence: options.advisoryTimestampEvidence,
    usedOfflineCache: data?.freshness?.usedOfflineCache,
  });
  return { valid: true, counts: makeCounts(findings), findings, errors: [], freshness };
}

export function normaliseGitleaks(raw, options = {}) {
  const parsed = parseJson(raw, 'gitleaks');
  if (parsed.error) {
    return { valid: false, counts: emptyCounts(), findings: [], errors: [parsed.error] };
  }
  const data = parsed.value;
  const records = Array.isArray(data)
    ? data
    : Array.isArray(data?.findings)
      ? data.findings
      : Array.isArray(data?.Leaks)
        ? data.Leaks
        : Array.isArray(data?.leaks)
          ? data.leaks
          : null;
  if (!records) {
    return {
      valid: false,
      counts: emptyCounts(),
      findings: [],
      errors: ['[gitleaks Parse Error] Expected a findings array'],
    };
  }

  const findings = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const ruleId = record.RuleID || record.ruleID || record.ruleId || 'gitleaks-secret';
    const file = record.File || record.file || 'unknown-file';
    const line = record.StartLine || record.startLine || 1;
    // Never copy Secret, Match, Author, Email, Commit, or Message into a report.
    findings.push(
      normalizedFinding({
        scanner: 'gitleaks',
        id: ruleId,
        severity: 'Critical',
        file,
        line,
        message: `Secret detected by gitleaks rule ${ruleId}`,
      }),
    );
  }

  return {
    valid: true,
    counts: makeCounts(findings),
    findings,
    errors: [],
    freshness: freshnessRecord({
      source: 'Gitleaks static detection rules',
      mode: options.mode || 'local',
      checkedAt: options.checkedAt,
      usedOfflineCache: false,
    }),
  };
}
