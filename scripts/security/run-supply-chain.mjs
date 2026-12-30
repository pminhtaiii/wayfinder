import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redactSensitiveText, stripDisallowedFields } from './write-report.mjs';
import { defaultRepoRoot, makeCounts, safeNow } from './supply-chain-findings.mjs';
import {
  VERIFIED_BRACES_ADVISORY,
  loadDependencyAdvisoryRegister,
  loadIgnoredGhas,
} from './dependency-advisories.mjs';
import {
  prepareRawReportDir,
  runPipAudit,
  runPnpmAudit,
  runSecretScan,
} from './supply-chain-audits.mjs';
export {
  loadDependencyAdvisoryRegister,
  loadIgnoredGhas,
  extractAdvisoryIdentifiers,
} from './dependency-advisories.mjs';
export { normalisePnpmAudit, runPnpmAudit } from './supply-chain-audits.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPORT_VERSION = '1.0.0';
const DEFAULT_OUTPUT = 'artifacts/security/supply-chain.json';
function deepSanitize(value) {
  const stripped = stripDisallowedFields(value);
  if (typeof stripped === 'string') return redactSensitiveText(stripped);
  if (Array.isArray(stripped)) return stripped.map((item) => deepSanitize(item));
  if (stripped && typeof stripped === 'object') {
    return Object.fromEntries(
      Object.entries(stripped).map(([key, item]) => [key, deepSanitize(item)]),
    );
  }
  return stripped;
}

function staleFreshnessError(scanner, freshness, checkedAt) {
  const timestamp = freshness?.advisoryDatabaseTimestamp || freshness?.advisoryQueriedAt;
  const maxHours = Number(freshness?.maxAdvisoryAgeHours);
  if (!timestamp || !Number.isFinite(maxHours)) return null;
  const advisoryMs = Date.parse(timestamp);
  const checkedMs = Date.parse(checkedAt);
  if (!Number.isFinite(advisoryMs) || !Number.isFinite(checkedMs))
    return `[${scanner} Freshness Error] Advisory timestamp is invalid`;
  if (advisoryMs > checkedMs || checkedMs - advisoryMs > maxHours * 60 * 60 * 1000) {
    return `[${scanner} Freshness Error] Advisory data is stale or from the future`;
  }
  return null;
}

export function runSupplyChainScan(options = {}) {
  const rootDir = resolve(options.rootDir || defaultRepoRoot);
  const strict = options.strict !== false;
  const nowFn = options.now || (() => new Date());
  const timestamp = safeNow(nowFn);
  const outputPath = resolve(rootDir, options.output || DEFAULT_OUTPUT);
  const temp = prepareRawReportDir(rootDir, options.rawReportDir);

  const advisoryRegister = loadDependencyAdvisoryRegister(rootDir, {
    ...options,
    currentDate: timestamp,
    now: nowFn,
  });
  const ignoredInfo = loadIgnoredGhas(rootDir, {
    ...options,
    currentDate: timestamp,
    now: nowFn,
  });
  const ignoredGhas = new Set(
    options.ignoredGhas
      ? typeof options.ignoredGhas === 'string'
        ? [options.ignoredGhas]
        : Array.from(options.ignoredGhas)
      : ignoredInfo,
  );
  if (options.ignoredGhas && options.ignoredGhas !== ignoredInfo) {
    const rawExplicit = options.ignoredGhas;
    const explicitList =
      typeof rawExplicit === 'string' ? [rawExplicit] : Array.from(rawExplicit || []);
    for (const item of explicitList) {
      if (typeof item === 'string' && item.trim()) {
        const upper = item.trim().toUpperCase();
        if (ignoredGhas instanceof Set) {
          ignoredGhas.add(upper);
        }
        if (!advisoryRegister.catalogedGhas.has(upper)) {
          ignoredInfo.errors.push(
            `[Supply Chain Policy Failure] Found uncataloged GHSA ignore: ${upper} without compensating controls`,
          );
        }
      }
    }
  }
  if (!ignoredInfo.verifiedBracesPatch) {
    for (const id of ignoredGhas) {
      if (String(id).trim().toUpperCase() === VERIFIED_BRACES_ADVISORY) ignoredGhas.delete(id);
    }
  }

  let pipAudit;
  let pnpmAudit;
  let gitleaks;
  try {
    pipAudit = runPipAudit({
      ...options,
      rootDir,
      checkedAt: timestamp,
      rawReportDir: temp.dir,
    });
    pnpmAudit = runPnpmAudit({ ...options, rootDir, checkedAt: timestamp, ignoredGhas });
    gitleaks = runSecretScan({
      ...options,
      rootDir,
      checkedAt: timestamp,
      rawReportDir: temp.dir,
    });
  } finally {
    if (temp.cleanup) rmSync(temp.dir, { recursive: true, force: true });
  }

  const findings = [pipAudit, pnpmAudit, gitleaks]
    .flatMap((scanner) => scanner.findings || [])
    .map((finding) => deepSanitize(finding));
  const dedupedFindings = [
    ...new Map(findings.map((finding) => [finding.fingerprint, finding])).values(),
  ];
  const counts = makeCounts(dedupedFindings);
  const errors = [pipAudit, pnpmAudit, gitleaks].flatMap((scanner) => scanner.errors || []);
  if (ignoredInfo.errors && ignoredInfo.errors.length > 0) {
    errors.push(...ignoredInfo.errors);
  }
  for (const [name, scanner] of [
    ['pip-audit', pipAudit],
    ['pnpm audit', pnpmAudit],
  ]) {
    const staleError = staleFreshnessError(name, scanner.freshness, timestamp);
    if (staleError) errors.push(staleError);
    if (strict) {
      const freshness = scanner.freshness || {};
      const kind = freshness.advisoryTimestampKind;
      const timestamp = freshness.advisoryDatabaseTimestamp || freshness.advisoryQueriedAt;
      const evidence = freshness.advisoryTimestampEvidence;
      const validProvenance =
        (kind === 'database' &&
          Boolean(freshness.advisoryDatabaseTimestamp) &&
          evidence === 'scanner-provided advisory database timestamp') ||
        (kind === 'queried-at' &&
          Boolean(freshness.advisoryQueriedAt) &&
          evidence === 'live registry query observed at checkedAt');
      if (!timestamp || !validProvenance) {
        errors.push(
          `[${name} Freshness Error] Advisory evidence has no verifiable timestamp/provenance`,
        );
      }
    }
  }
  if (counts.Critical > 0)
    errors.push(`[Supply Chain Policy Failure] Found ${counts.Critical} Critical finding(s)`);
  if (counts.High > 0)
    errors.push(`[Supply Chain Policy Failure] Found ${counts.High} High finding(s)`);

  const report = deepSanitize({
    version: REPORT_VERSION,
    timestamp,
    counts,
    findings: dedupedFindings,
    pipAudit,
    pnpmAudit,
    gitleaks,
    ignoredAdvisories: [
      ...(ignoredGhas instanceof Set ? ignoredGhas : loadIgnoredGhas(rootDir, options)),
    ],
    exceptions: advisoryRegister.exceptions,
    errors,
  });

  let writeError = null;
  try {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch {
    writeError = '[Supply Chain Report Error] Failed to write sanitized report';
    errors.push(writeError);
  }

  const passed = errors.length === 0 && counts.Critical === 0 && counts.High === 0;
  return {
    passed,
    exitCode: passed && !writeError ? 0 : 1,
    counts,
    findings: dedupedFindings,
    errors,
    report: deepSanitize({ ...report, errors }),
    outputPath,
  };
}

/* eslint-disable no-console */
export function main(argv = process.argv.slice(2), dependencies = {}) {
  const logFn = dependencies.logFn || console.log;
  const errFn = dependencies.errFn || console.error;
  const exitFn = dependencies.exitFn || process.exit;
  let output;
  let strict = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      logFn('Usage: node scripts/security/run-supply-chain.mjs [--output <path>] [--strict]');
      return exitFn(0);
    }
    if (arg === '--strict') {
      strict = true;
      continue;
    }
    if (arg === '--output' || arg === '-o') {
      output = argv[index + 1];
      index += 1;
      if (!output) {
        errFn(`Missing output path after ${arg}`);
        return exitFn(1);
      }
      continue;
    }
    errFn(`Unknown option: ${arg}`);
    return exitFn(1);
  }

  const result = runSupplyChainScan({ ...dependencies, output, strict });
  logFn(`Supply-chain report: ${result.outputPath}`);
  logFn(
    `Findings: ${result.findings.length} (Critical ${result.counts.Critical}, High ${result.counts.High})`,
  );
  if (!result.passed) {
    for (const error of result.errors) errFn(error);
  }
  return exitFn(result.exitCode);
}
/* eslint-enable no-console */

const isMain =
  process.argv[1] &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    resolve(process.argv[1]) === resolve(__filename));

if (isMain) main();
