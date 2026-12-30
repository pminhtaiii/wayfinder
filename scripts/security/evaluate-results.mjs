import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  normalizeCoveragePolicy,
  loadCoveragePolicy,
  evaluateCoverage,
} from './coverage-policy.mjs';
import { evaluateSast, evaluateDast } from './security-findings.mjs';
import {
  evaluateDetectorMetrics,
  evaluateInvariants,
  verifyShardUnion,
  hasValidReportVersion,
  validateReportSchemas,
} from './security-evidence.mjs';
import { evaluateSupplyChain, evaluateStaticSecurityResults } from './static-security-results.mjs';
export {
  normalizeCoveragePolicy,
  loadCoveragePolicy,
  evaluateCoverage,
} from './coverage-policy.mjs';
export {
  RECOGNIZED_SEVERITY_KEYS,
  hasValidSeverityCounts,
  validateExplicitCounts,
  evaluateSast,
  evaluateDast,
} from './security-findings.mjs';
export {
  evaluateDetectorMetrics,
  evaluateInvariants,
  verifyShardUnion,
  validateReportSchemas,
} from './security-evidence.mjs';
export { evaluateSupplyChain } from './static-security-results.mjs';

const __filename = fileURLToPath(import.meta.url);

/**
 * Top-level evaluation function aggregating and evaluating reports from directory.
 * Returns verdict and exit code (0 for pass, 1 for fail).
 *
 * @param {string|object} optionsOrDir Directory path or options object
 * @returns {{ passed: boolean, exitCode: 0|1, errors: string[], summary: object, reports: object }}
 */
export function evaluateSecurityResults(optionsOrDir) {
  let targetDir = 'artifacts/security';
  let scope = 'full';
  let manifestPath = null;
  let currentDate = new Date().toISOString();
  let maxAdvisoryAgeHours = 24;
  let coveragePolicyPath;
  let coveragePolicyOverride;
  let hasCoveragePolicyOverride = false;

  if (typeof optionsOrDir === 'string') {
    targetDir = optionsOrDir;
  } else if (optionsOrDir && typeof optionsOrDir === 'object') {
    if (optionsOrDir.directory) targetDir = optionsOrDir.directory;
    if (optionsOrDir.scope) scope = optionsOrDir.scope;
    if (optionsOrDir.manifest) manifestPath = optionsOrDir.manifest;
    else if (optionsOrDir.manifestPath) manifestPath = optionsOrDir.manifestPath;
    if (optionsOrDir.currentDate) currentDate = optionsOrDir.currentDate;
    if (optionsOrDir.maxAdvisoryAgeHours !== undefined) {
      maxAdvisoryAgeHours = optionsOrDir.maxAdvisoryAgeHours;
    }
    if (Object.prototype.hasOwnProperty.call(optionsOrDir, 'coveragePolicy')) {
      coveragePolicyOverride = optionsOrDir.coveragePolicy;
      hasCoveragePolicyOverride = true;
    } else if (optionsOrDir.coveragePolicyPath) {
      coveragePolicyPath = optionsOrDir.coveragePolicyPath;
    }
  }

  if (scope === 'static') {
    return evaluateStaticSecurityResults({
      directory: targetDir,
      currentDate,
      maxAdvisoryAgeHours,
    });
  }

  const resolvedDir = resolve(targetDir);
  const errors = [];
  const reports = {};
  const policyResult = hasCoveragePolicyOverride
    ? (() => {
        const normalized = normalizeCoveragePolicy(coveragePolicyOverride);
        return { policy: normalized.policy, errors: normalized.errors };
      })()
    : loadCoveragePolicy(coveragePolicyPath);
  if (policyResult.errors.length > 0) errors.push(...policyResult.errors);

  if (!existsSync(resolvedDir)) {
    return {
      passed: false,
      exitCode: 1,
      errors: [`[Fail-Closed] Security reports directory does not exist: ${resolvedDir}`],
      summary: {},
      reports: {},
    };
  }

  // 1. Read coverage report
  const covJsonPath = join(resolvedDir, 'coverage.json');
  const covXmlPath = join(resolvedDir, 'coverage.xml');
  if (existsSync(covJsonPath)) {
    try {
      reports.coverage = JSON.parse(readFileSync(covJsonPath, 'utf8'));
      if (!hasValidReportVersion(reports.coverage)) {
        errors.push('[Fail-Closed] Missing or invalid version in coverage report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse coverage.json: ${err.message}`);
    }
  } else if (existsSync(covXmlPath)) {
    try {
      reports.coverage = readFileSync(covXmlPath, 'utf8');
      if (!hasValidReportVersion(reports.coverage)) {
        errors.push('[Fail-Closed] Missing or invalid version in coverage report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to read coverage.xml: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: coverage.json or coverage.xml');
  }

  // 2. Read SAST report
  const sastPath = join(resolvedDir, 'sast.json');
  if (existsSync(sastPath)) {
    try {
      reports.sast = JSON.parse(readFileSync(sastPath, 'utf8'));
      if (!hasValidReportVersion(reports.sast)) {
        errors.push('[Fail-Closed] Missing or invalid version in sast report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse sast.json: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: sast.json');
  }

  // 3. Read Supply Chain report
  const scPath = join(resolvedDir, 'supply-chain.json');
  if (existsSync(scPath)) {
    try {
      reports.supplyChain = JSON.parse(readFileSync(scPath, 'utf8'));
      if (!hasValidReportVersion(reports.supplyChain)) {
        errors.push('[Fail-Closed] Missing or invalid version in supply chain report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse supply-chain.json: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: supply-chain.json');
  }

  // 4. Read DAST report
  const dastPath = join(resolvedDir, 'dast.json');
  if (existsSync(dastPath)) {
    try {
      reports.dast = JSON.parse(readFileSync(dastPath, 'utf8'));
      if (!hasValidReportVersion(reports.dast)) {
        errors.push('[Fail-Closed] Missing or invalid version in dast report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse dast.json: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: dast.json');
  }

  // 5. Read Detector Corpus report
  const detPath = join(resolvedDir, 'detector-corpus.json');
  if (existsSync(detPath)) {
    try {
      reports.detectorCorpus = JSON.parse(readFileSync(detPath, 'utf8'));
      if (!hasValidReportVersion(reports.detectorCorpus)) {
        errors.push('[Fail-Closed] Missing or invalid version in detector corpus report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse detector-corpus.json: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: detector-corpus.json');
  }

  // 6. Read Invariant Corpus report
  const invPath = join(resolvedDir, 'invariant-corpus.json');
  if (existsSync(invPath)) {
    try {
      reports.invariantCorpus = JSON.parse(readFileSync(invPath, 'utf8'));
      if (!hasValidReportVersion(reports.invariantCorpus)) {
        errors.push('[Fail-Closed] Missing or invalid version in invariant corpus report');
      }
    } catch (err) {
      errors.push(`[Fail-Closed] Failed to parse invariant-corpus.json: ${err.message}`);
    }
  } else {
    errors.push('[Fail-Closed] Missing required report: invariant-corpus.json');
  }

  // If any report missing or corrupt, fail closed immediately
  if (errors.length > 0) {
    return {
      passed: false,
      exitCode: 1,
      errors,
      summary: {},
      reports,
    };
  }

  // Validate report schemas
  const schemaValidation = validateReportSchemas(reports);
  if (!schemaValidation.valid) {
    errors.push(...schemaValidation.errors);
    return {
      passed: false,
      exitCode: 1,
      errors,
      summary: {},
      reports,
    };
  }

  // Evaluate Coverage
  const covEval = evaluateCoverage(reports.coverage, { policy: policyResult.policy });
  if (!covEval.passed) errors.push(...covEval.errors);

  // Evaluate SAST
  const sastEval = evaluateSast(reports.sast);
  if (!sastEval.passed) errors.push(...sastEval.errors);

  // Evaluate Supply Chain & Exceptions
  const scEval = evaluateSupplyChain(reports.supplyChain, { currentDate });
  if (!scEval.passed) errors.push(...scEval.errors);

  // Evaluate DAST
  const dastEval = evaluateDast(reports.dast);
  if (!dastEval.passed) errors.push(...dastEval.errors);

  // Evaluate Detector Corpus
  const detEval = evaluateDetectorMetrics(reports.detectorCorpus);
  if (!detEval.passed) errors.push(...detEval.errors);

  // Evaluate Invariant Corpus
  const invEval = evaluateInvariants(reports.invariantCorpus);
  if (!invEval.passed) errors.push(...invEval.errors);

  // Multi-shard manifest verification
  if (manifestPath) {
    if (!existsSync(manifestPath)) {
      errors.push('[Shard Manifest Error] Specified manifest file does not exist: ' + manifestPath);
    } else {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const shardEval = verifyShardUnion(manifest);
        if (!shardEval.valid) errors.push(...shardEval.errors);
      } catch (err) {
        errors.push(`[Shard Manifest Error] Failed to read shard manifest: ${err.message}`);
      }
    }
  } else {
    const autoManifestPath = join(resolvedDir, 'manifest.json');
    if (existsSync(autoManifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(autoManifestPath, 'utf8'));
        const shardEval = verifyShardUnion(manifest);
        if (!shardEval.valid) errors.push(...shardEval.errors);
      } catch (err) {
        errors.push(`[Shard Manifest Error] Failed to read shard manifest: ${err.message}`);
      }
    }
  }

  const passed = errors.length === 0;
  const exitCode = passed ? 0 : 1;

  const summary = {
    coverage: covEval.metrics,
    sast: sastEval.counts,
    supplyChain: scEval.counts,
    dast: dastEval.metrics,
    detectorCorpus: detEval.metrics,
    invariants: invEval.metrics,
  };

  return {
    passed,
    exitCode,
    errors,
    summary,
    reports,
  };
}

// CLI Execution
/* eslint-disable no-console */
const isMain =
  process.argv[1] &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  const args = process.argv.slice(2);
  let directory = 'artifacts/security';
  let manifest = null;
  let date = new Date().toISOString();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--directory' || arg === '-d') {
      directory = args[++i];
    } else if (arg === '--manifest' || arg === '-m') {
      manifest = args[++i];
    } else if (arg === '--date') {
      date = args[++i];
    }
  }

  console.log('===============================================================');
  console.log('         SECURITY RESULTS EVALUATION ENGINE & GATE             ');
  console.log('===============================================================');
  console.log(`Directory:   ${directory}`);
  console.log(`Eval Date:   ${date}`);
  if (manifest) console.log(`Manifest:    ${manifest}`);
  console.log('---------------------------------------------------------------');

  const result = evaluateSecurityResults({ directory, manifest, currentDate: date });

  if (result.summary && result.summary.coverage) {
    console.log('\n--- EVALUATION SUMMARY ---');
    console.log(
      `Statement Coverage: ${result.summary.coverage.statementCoverage}% (min 95.0%) | Branch: ${result.summary.coverage.branchCoverage}% (min 90.0%)`,
    );
    console.log(
      `SAST Findings:      Critical: ${result.summary.sast?.Critical ?? 0}, High: ${result.summary.sast?.High ?? 0}`,
    );
    console.log(
      `Supply Chain:       Critical: ${result.summary.supplyChain?.Critical ?? 0}, High: ${result.summary.supplyChain?.High ?? 0}`,
    );
    console.log(
      `DAST Exit Code:     ${result.summary.dast?.exitCode ?? 'N/A'}, Endpoints Checked: ${result.summary.dast?.endpointsChecked ?? 0}`,
    );
    if (result.summary.detectorCorpus?.aggregate) {
      const agg = result.summary.detectorCorpus.aggregate;
      console.log(
        `Detector Aggregate: TPR ${(agg.tpr * 100).toFixed(2)}% (min 95.0%) | FPR ${(agg.fpr * 100).toFixed(2)}% (max 2.0%)`,
      );
    }
    if (result.summary.invariants) {
      const inv = result.summary.invariants;
      console.log(
        `Invariants:         ${inv.passed}/${inv.total} passed (${(inv.passRate * 100).toFixed(1)}%)`,
      );
    }
  }

  console.log('\n---------------------------------------------------------------');
  if (result.passed) {
    console.log('>>> [SECURITY EVALUATION VERDICT]: PASSED (exit code 0)');
    console.log('===============================================================');
    process.exit(0);
  } else {
    console.error('>>> [SECURITY EVALUATION VERDICT]: FAILED (exit code 1)');
    console.error(`\nFound ${result.errors.length} failure(s):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    console.log('===============================================================');
    process.exit(1);
  }
}
