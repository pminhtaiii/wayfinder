import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  hasValidSeverityCounts,
  validateExplicitCounts,
  evaluateSast,
} from './security-findings.mjs';

/**
 * Evaluates supply chain (pip-audit, pnpm audit, Gitleaks) findings:
 * 0 Critical, 0 High findings; expired exceptions cause failure.
 *
 * @param {object} supplyChainData
 * @param {object} [options]
 * @param {string} [options.currentDate]
 * @returns {{ passed: boolean, errors: string[], counts: object, exceptions: any[] }}
 */
export function evaluateSupplyChain(supplyChainData, options = {}) {
  const errors = [];
  if (!supplyChainData || typeof supplyChainData !== 'object') {
    return {
      passed: false,
      errors: ['[Supply Chain Error] Invalid supply chain report format'],
      counts: { Critical: 0, High: 0 },
      exceptions: [],
    };
  }

  if (supplyChainData.errors !== undefined) {
    if (!Array.isArray(supplyChainData.errors)) {
      errors.push('[Supply Chain Error] Scanner errors must be an array');
    } else if (supplyChainData.errors.length > 0) {
      errors.push(
        `[Supply Chain Error] Scanner reported execution error(s): ${JSON.stringify(supplyChainData.errors)}`,
      );
    }
  }
  for (const [key, label] of [
    ['pipAudit', 'pip-audit'],
    ['pnpmAudit', 'pnpm audit'],
    ['gitleaks', 'gitleaks'],
  ]) {
    const scanner = supplyChainData[key];
    if (!scanner || typeof scanner !== 'object' || Array.isArray(scanner)) continue;
    if (scanner.errors !== undefined) {
      if (!Array.isArray(scanner.errors)) {
        errors.push(`[Supply Chain Error] ${label} errors must be an array`);
      } else if (scanner.errors.length > 0) {
        errors.push(
          `[Supply Chain Error] ${label} reported execution error(s): ${JSON.stringify(scanner.errors)}`,
        );
      }
    }
  }
  if (options.requireFreshness) {
    errors.push(...validateStaticSupplyChainFreshness(supplyChainData, options));
  }

  // Require scanner execution evidence
  const hasEvidence =
    Array.isArray(supplyChainData.findings) ||
    Boolean(supplyChainData.pipAudit) ||
    Boolean(supplyChainData.pnpmAudit) ||
    Boolean(supplyChainData.gitleaks) ||
    hasValidSeverityCounts(supplyChainData.counts);
  if (!hasEvidence) {
    errors.push(
      '[Supply Chain Error] Missing scanner execution evidence (findings, sub-scanner reports, or counts required)',
    );
  }

  const currentDateMs = options.currentDate ? Date.parse(options.currentDate) : Date.now();

  // Check exceptions for expiry
  const exceptions = Array.isArray(supplyChainData.exceptions) ? supplyChainData.exceptions : [];
  const validExceptionIds = new Set();

  for (const exc of exceptions) {
    const excId = exc.id || exc.fingerprint || 'unknown-exception';
    if (!exc.expiry) {
      errors.push(
        `[Supply Chain Exception Error] Exception "${excId}" missing required expiry date`,
      );
      continue;
    }
    const expiryMs = Date.parse(exc.expiry);
    if (isNaN(expiryMs)) {
      errors.push(
        `[Supply Chain Exception Error] Exception "${excId}" has invalid expiry format: ${exc.expiry}`,
      );
      continue;
    }
    if (expiryMs < currentDateMs) {
      errors.push(
        `[Expired Security Exception] Exception "${excId}" expired on ${exc.expiry} (evaluated as of ${options.currentDate || new Date(currentDateMs).toISOString()})`,
      );
    } else {
      validExceptionIds.add(excId);
      if (exc.id) validExceptionIds.add(exc.id);
      if (exc.fingerprint) validExceptionIds.add(exc.fingerprint);
    }
  }

  let criticalCount = 0;
  let highCount = 0;

  const rawFindings = Array.isArray(supplyChainData.findings)
    ? supplyChainData.findings
    : [
        ...(supplyChainData.pipAudit?.findings || []),
        ...(supplyChainData.pnpmAudit?.findings || []),
        ...(supplyChainData.gitleaks?.findings || []),
      ];

  for (const f of rawFindings) {
    const id = f.id || f.fingerprint || f.ruleId || '';
    if (validExceptionIds.has(id)) {
      // Finding suppressed by valid active exception
      continue;
    }
    const sev = String(f.severity || '').toLowerCase();
    if (sev.includes('crit')) criticalCount++;
    else if (sev.includes('high') || sev === 'error') highCount++;
  }

  // Explicit counts validation
  if (supplyChainData.counts !== undefined) {
    errors.push(...validateExplicitCounts(supplyChainData.counts, 'Supply Chain'));
  }

  // If finding objects are present, they are the source of truth for severity counts and suppression.
  if (
    rawFindings.length === 0 &&
    supplyChainData.counts &&
    typeof supplyChainData.counts === 'object'
  ) {
    if (typeof supplyChainData.counts.Critical === 'number')
      criticalCount = supplyChainData.counts.Critical;
    if (typeof supplyChainData.counts.High === 'number') highCount = supplyChainData.counts.High;
  }

  if (criticalCount > 0) {
    errors.push(
      `[Supply Chain Policy Failure] Found ${criticalCount} unsuppressed Critical vulnerability finding(s).`,
    );
  }
  if (highCount > 0) {
    errors.push(
      `[Supply Chain Policy Failure] Found ${highCount} unsuppressed High vulnerability finding(s).`,
    );
  }

  return {
    passed: errors.length === 0,
    errors,
    counts: { Critical: criticalCount, High: highCount },
    exceptions,
  };
}

function isValidTimestamp(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  return Number.isFinite(Date.parse(value));
}

function staticReportVersion(report, expectedVersion, label, errors) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    errors.push(`[Static Schema Error] ${label} report must be an object`);
    return;
  }
  if (report.version !== expectedVersion) {
    errors.push(
      `[Static Schema Error] ${label} report version must be ${expectedVersion}; received ${String(report.version)}`,
    );
  }
}

function validateStaticSupplyChainFreshness(supplyChainData, options = {}) {
  const errors = [];
  const currentDate = options.currentDate || new Date().toISOString();
  const maxAdvisoryAgeHours = Number(options.maxAdvisoryAgeHours ?? 24);
  const currentDateMs = Date.parse(currentDate);

  if (!isValidTimestamp(supplyChainData?.timestamp)) {
    errors.push('[Static Freshness Error] Supply-chain report timestamp is missing or invalid');
  } else if (
    Number.isFinite(currentDateMs) &&
    Date.parse(supplyChainData.timestamp) > currentDateMs
  ) {
    errors.push('[Static Freshness Error] Supply-chain report timestamp is from the future');
  }

  const scanners = [
    ['pipAudit', 'pip-audit'],
    ['pnpmAudit', 'pnpm audit'],
    ['gitleaks', 'gitleaks'],
  ];

  for (const [key, label] of scanners) {
    const scanner = supplyChainData?.[key];
    if (!scanner || typeof scanner !== 'object' || Array.isArray(scanner)) {
      errors.push(`[Static Schema Error] Missing ${label} scanner evidence`);
      continue;
    }
    if (!isValidTimestamp(scanner.timestamp)) {
      errors.push(`[Static Freshness Error] ${label} timestamp is missing or invalid`);
    }
    if (!Array.isArray(scanner.errors)) {
      errors.push(`[Static Schema Error] ${label} errors must be an array`);
    }
    const freshness = scanner.freshness;
    if (!freshness || typeof freshness !== 'object' || Array.isArray(freshness)) {
      errors.push(`[Static Freshness Error] ${label} freshness metadata is missing`);
      continue;
    }
    if (typeof freshness.source !== 'string' || freshness.source.trim() === '') {
      errors.push(`[Static Freshness Error] ${label} freshness source is missing`);
    }
    if (typeof freshness.mode !== 'string' || freshness.mode.trim() === '') {
      errors.push(`[Static Freshness Error] ${label} freshness mode is missing`);
    }
    if (!isValidTimestamp(freshness.checkedAt)) {
      errors.push(`[Static Freshness Error] ${label} freshness checkedAt is missing or invalid`);
    }
    if (typeof freshness.usedOfflineCache !== 'boolean') {
      errors.push(`[Static Freshness Error] ${label} freshness usedOfflineCache must be boolean`);
    } else if (freshness.usedOfflineCache) {
      errors.push(`[Static Freshness Error] ${label} used an offline advisory cache`);
    }

    const advisoryTimestamp =
      freshness.advisoryDatabaseTimestamp ??
      freshness.advisoryQueriedAt ??
      scanner.advisoryDatabaseTimestamp;
    const requiresAdvisoryFreshness = key === 'pipAudit' || key === 'pnpmAudit';
    if (
      requiresAdvisoryFreshness &&
      (advisoryTimestamp === undefined || advisoryTimestamp === null)
    ) {
      errors.push(`[Static Freshness Error] ${label} advisory timestamp is missing`);
    } else if (
      requiresAdvisoryFreshness &&
      ((freshness.advisoryTimestampKind !== 'database' &&
        freshness.advisoryTimestampKind !== 'queried-at') ||
        (freshness.advisoryTimestampKind === 'database' &&
          (typeof freshness.advisoryDatabaseTimestamp !== 'string' ||
            freshness.advisoryTimestampEvidence !==
              'scanner-provided advisory database timestamp')) ||
        (freshness.advisoryTimestampKind === 'queried-at' &&
          (typeof freshness.advisoryQueriedAt !== 'string' ||
            freshness.advisoryTimestampEvidence !== 'live registry query observed at checkedAt')))
    ) {
      errors.push(`[Static Freshness Error] ${label} advisory timestamp provenance is missing`);
    } else if (advisoryTimestamp !== undefined && advisoryTimestamp !== null) {
      if (!isValidTimestamp(advisoryTimestamp)) {
        errors.push(`[Static Freshness Error] ${label} advisory timestamp is invalid`);
      } else if (Number.isFinite(currentDateMs)) {
        const advisoryDateMs = Date.parse(advisoryTimestamp);
        if (
          advisoryDateMs > currentDateMs ||
          currentDateMs - advisoryDateMs > maxAdvisoryAgeHours * 60 * 60 * 1000
        ) {
          errors.push(
            `[Static Freshness Error] ${label} advisory data is stale or from the future`,
          );
        }
      }
    }
  }

  return errors;
}

function readStaticJsonReport(directory, fileName, errors) {
  const path = join(directory, fileName);
  if (!existsSync(path)) {
    errors.push(`[Fail-Closed] Missing required report: ${fileName}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    errors.push(`[Fail-Closed] Failed to parse ${fileName}: ${error.message}`);
    return null;
  }
}

export function evaluateStaticSecurityResults({ directory, currentDate, maxAdvisoryAgeHours }) {
  const resolvedDir = resolve(directory);
  const errors = [];
  const reports = {};
  if (!existsSync(resolvedDir)) {
    return {
      passed: false,
      exitCode: 1,
      errors: [`[Fail-Closed] Security reports directory does not exist: ${resolvedDir}`],
      summary: {},
      reports,
    };
  }

  reports.sast = readStaticJsonReport(resolvedDir, 'sast.json', errors);
  reports.supplyChain = readStaticJsonReport(resolvedDir, 'supply-chain.json', errors);
  if (errors.length > 0) {
    return { passed: false, exitCode: 1, errors, summary: {}, reports };
  }

  staticReportVersion(reports.sast, '2.1.0', 'SAST', errors);
  staticReportVersion(reports.supplyChain, '1.0.0', 'Supply-chain', errors);
  if (!Array.isArray(reports.sast.runs)) {
    errors.push('[Static Schema Error] SAST SARIF report must contain a runs array');
  }
  if (!Array.isArray(reports.supplyChain.errors)) {
    errors.push('[Static Schema Error] Supply-chain report errors must be an array');
  }
  if (Array.isArray(reports.supplyChain.errors) && reports.supplyChain.errors.length > 0) {
    errors.push(
      `[Supply Chain Error] Scanner reported execution error(s): ${JSON.stringify(reports.supplyChain.errors)}`,
    );
  }
  for (const [key, label] of [
    ['pipAudit', 'pip-audit'],
    ['pnpmAudit', 'pnpm audit'],
    ['gitleaks', 'gitleaks'],
  ]) {
    const scanner = reports.supplyChain[key];
    if (scanner && Array.isArray(scanner.errors) && scanner.errors.length > 0) {
      errors.push(
        `[Supply Chain Error] ${label} reported execution error(s): ${JSON.stringify(scanner.errors)}`,
      );
    }
  }
  errors.push(
    ...validateStaticSupplyChainFreshness(reports.supplyChain, {
      currentDate,
      maxAdvisoryAgeHours,
    }),
  );

  if (reports.supplyChain.counts === undefined) {
    errors.push('[Static Schema Error] Supply-chain report must include explicit counts');
  } else {
    errors.push(...validateExplicitCounts(reports.supplyChain.counts, 'Supply Chain'));
  }
  if (Array.isArray(reports.supplyChain.exceptions)) {
    const currentDateMs = Date.parse(currentDate);
    for (const exception of reports.supplyChain.exceptions) {
      const id = exception?.id || exception?.fingerprint || 'unknown-exception';
      const expiry = exception?.expiry ?? exception?.expiresAt;
      if (!isValidTimestamp(expiry)) {
        errors.push(
          `[Supply Chain Exception Error] Exception "${id}" missing or invalid expiry date`,
        );
      } else if (Number.isFinite(currentDateMs) && Date.parse(expiry) < currentDateMs) {
        errors.push(`[Expired Security Exception] Exception "${id}" expired on ${expiry}`);
      }
    }
  } else {
    errors.push('[Static Schema Error] Supply-chain exceptions must be an array');
  }

  const sastEval = evaluateSast(reports.sast);
  if (!sastEval.passed) errors.push(...sastEval.errors);
  const supplyChainEval = evaluateSupplyChain(reports.supplyChain, {
    currentDate,
    maxAdvisoryAgeHours,
    requireFreshness: true,
  });
  if (!supplyChainEval.passed) errors.push(...supplyChainEval.errors);

  const passed = errors.length === 0;
  return {
    passed,
    exitCode: passed ? 0 : 1,
    errors,
    summary: { sast: sastEval.counts, supplyChain: supplyChainEval.counts },
    reports,
  };
}
