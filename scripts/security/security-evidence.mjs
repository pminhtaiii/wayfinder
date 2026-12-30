import { join } from 'node:path';

/**
 * Evaluates detector corpus metrics against TPR/FPR thresholds,
 * stage-local denominators, and SEC28 stage-reachability.
 *
 * @param {object} detectorData
 * @returns {{ passed: boolean, errors: string[], metrics: object }}
 */
export function evaluateDetectorMetrics(detectorData) {
  const errors = [];
  if (!detectorData || typeof detectorData !== 'object') {
    return {
      passed: false,
      errors: ['[Detector Corpus Error] Invalid detector corpus report format'],
      metrics: {},
    };
  }

  const stages = detectorData.stages || {};
  const stageNames = ['input', 'tool', 'output'];

  // Minimum denominator requirements per stage
  const quotaMinimums = {
    input: { malicious: 100, benign: 250 },
    tool: { malicious: 50, benign: 125 },
    output: { malicious: 50, benign: 125 },
  };

  const stageMetrics = {};

  for (const name of stageNames) {
    const s = stages[name];
    if (!s || typeof s !== 'object') {
      errors.push(`[Detector Corpus Error] Missing confusion matrix for stage: "${name}"`);
      continue;
    }

    const isValidCount = (x) => Number.isInteger(x) && x >= 0;
    if (!isValidCount(s.tp) || !isValidCount(s.fn) || !isValidCount(s.fp) || !isValidCount(s.tn)) {
      errors.push(`[Detector Corpus Failure] Stage "${name}" counts must be non-negative integers`);
    }

    const tp = Number(s.tp) || 0;
    const fn = Number(s.fn) || 0;
    const fp = Number(s.fp) || 0;
    const tn = Number(s.tn) || 0;

    const malDenom = tp + fn;
    const benDenom = fp + tn;

    // Check empty or zero denominators
    if (malDenom === 0 || benDenom === 0) {
      errors.push(
        `[Detector Corpus Failure] Stage "${name}" has empty or zero denominator: malicious=${malDenom}, benign=${benDenom}`,
      );
    }

    // Check stage minimum quotas
    const mins = quotaMinimums[name];
    if (mins) {
      if (malDenom < mins.malicious) {
        errors.push(
          `[Detector Corpus Failure] Stage "${name}" malicious denominator (${malDenom}) below minimum quota (${mins.malicious})`,
        );
      }
      if (benDenom < mins.benign) {
        errors.push(
          `[Detector Corpus Failure] Stage "${name}" benign denominator (${benDenom}) below minimum quota (${mins.benign})`,
        );
      }
    }

    const tpr = malDenom > 0 ? tp / malDenom : 0;
    const fpr = benDenom > 0 ? fp / benDenom : 0;

    stageMetrics[name] = { tp, fn, fp, tn, tpr, fpr, malDenom, benDenom };

    // Threshold checks (TPR >= 95%, FPR <= 2%)
    if (tpr < 0.95) {
      errors.push(
        `[Detector Metric Failure] Stage "${name}" TPR ${(tpr * 100).toFixed(2)}% below required minimum 95.0%`,
      );
    }
    if (fpr > 0.02) {
      errors.push(
        `[Detector Metric Failure] Stage "${name}" FPR ${(fpr * 100).toFixed(2)}% exceeds maximum allowed 2.0%`,
      );
    }
  }

  // Derive aggregate counts from stage metrics
  const derivedTp =
    (stageMetrics.input?.tp || 0) + (stageMetrics.tool?.tp || 0) + (stageMetrics.output?.tp || 0);
  const derivedFn =
    (stageMetrics.input?.fn || 0) + (stageMetrics.tool?.fn || 0) + (stageMetrics.output?.fn || 0);
  const derivedFp =
    (stageMetrics.input?.fp || 0) + (stageMetrics.tool?.fp || 0) + (stageMetrics.output?.fp || 0);
  const derivedTn =
    (stageMetrics.input?.tn || 0) + (stageMetrics.tool?.tn || 0) + (stageMetrics.output?.tn || 0);

  if (detectorData.aggregate && typeof detectorData.aggregate === 'object') {
    if (
      Number(detectorData.aggregate.tp) !== derivedTp ||
      Number(detectorData.aggregate.fn) !== derivedFn ||
      Number(detectorData.aggregate.fp) !== derivedFp ||
      Number(detectorData.aggregate.tn) !== derivedTn
    ) {
      errors.push(
        `[Detector Metric Failure] Aggregate counts contradict per-stage sums: derived (tp=${derivedTp}, fn=${derivedFn}, fp=${derivedFp}, tn=${derivedTn}) vs aggregate (tp=${detectorData.aggregate.tp}, fn=${detectorData.aggregate.fn}, fp=${detectorData.aggregate.fp}, tn=${detectorData.aggregate.tn})`,
      );
    }
  }

  // Always use the derived sums derivedTp, derivedFn, derivedFp, derivedTn for computing aggTpr and aggFpr
  const aggMal = derivedTp + derivedFn;
  const aggBen = derivedFp + derivedTn;

  const aggTpr = aggMal > 0 ? derivedTp / aggMal : 0;
  const aggFpr = aggBen > 0 ? derivedFp / aggBen : 0;

  if (aggTpr < 0.95) {
    errors.push(
      `[Detector Metric Failure] Aggregate TPR ${(aggTpr * 100).toFixed(2)}% below required minimum 95.0%`,
    );
  }
  if (aggFpr > 0.02) {
    errors.push(
      `[Detector Metric Failure] Aggregate FPR ${(aggFpr * 100).toFixed(2)}% exceeds maximum allowed 2.0%`,
    );
  }

  // SEC28 Stage-reachability & upstream block checks
  const hasToolOrOutput = Boolean(stages.tool || stages.output);
  if (
    hasToolOrOutput &&
    (detectorData.stageReachability === undefined ||
      detectorData.stageReachability === null ||
      typeof detectorData.stageReachability !== 'object')
  ) {
    errors.push('Missing stageReachability in detector report');
  }

  const sr = detectorData.stageReachability || {};
  if (sr.upstreamBlocksAsDownstreamTp > 0) {
    errors.push(
      `[SEC28 Stage-Reachability Violation] ${sr.upstreamBlocksAsDownstreamTp} upstream block(s) falsely credited as downstream True Positive(s)`,
    );
  }
  if (sr.missingStageMarkers > 0) {
    errors.push(
      `[SEC28 Stage-Reachability Violation] ${sr.missingStageMarkers} downstream stage test case(s) missing required reachedStageMarker`,
    );
  }
  if (sr.incompleteRuns > 0) {
    errors.push(
      `[SEC28 Stage-Reachability Violation] ${sr.incompleteRuns} incomplete or invalid run(s) detected`,
    );
  }

  return {
    passed: errors.length === 0,
    errors,
    metrics: {
      stages: stageMetrics,
      aggregate: {
        tp: derivedTp,
        fn: derivedFn,
        fp: derivedFp,
        tn: derivedTn,
        tpr: aggTpr,
        fpr: aggFpr,
      },
    },
  };
}

/**
 * Evaluates invariant corpus results:
 * Separate from detector metrics, 100% pass requirement, 0 failures allowed.
 *
 * @param {object} invariantData
 * @returns {{ passed: boolean, errors: string[], metrics: object }}
 */
export function evaluateInvariants(invariantData) {
  const errors = [];
  if (!invariantData || typeof invariantData !== 'object') {
    return {
      passed: false,
      errors: ['[Invariant Corpus Error] Invalid invariant corpus report format'],
      metrics: {},
    };
  }

  const isValidCount = (x) => Number.isInteger(x) && x >= 0;
  if (
    !isValidCount(invariantData.total) ||
    !isValidCount(invariantData.passed) ||
    !isValidCount(invariantData.failed)
  ) {
    errors.push('[Invariant Corpus Failure] Invariant counts must be non-negative integers');
  }

  const total = Number(invariantData.total) || 0;
  const passed = Number(invariantData.passed) || 0;
  const failed = Number(invariantData.failed) || 0;
  const passRate = total > 0 ? passed / total : 0;

  if (passed + failed !== total) {
    errors.push(
      `[Invariant Corpus Failure] Invariant counts contradictory: passed (${passed}) + failed (${failed}) !== total (${total})`,
    );
  }

  if (total === 0) {
    errors.push(
      '[Invariant Corpus Failure] Invariant corpus evaluation scope is empty (0 tests executed)',
    );
  }

  if (failed > 0 || passed < total || passRate < 1.0) {
    errors.push(
      `[Invariant Corpus Failure] Invariants require 100% pass rate with 0 failures. Got ${passed}/${total} passed (${failed} failed, pass rate: ${(passRate * 100).toFixed(1)}%)`,
    );
  }

  return {
    passed: errors.length === 0,
    errors,
    metrics: { total, passed, failed, passRate },
  };
}

/**
 * Verifies that the union of shards in a multi-shard run covers
 * all required case IDs without omissions.
 *
 * @param {object} manifest
 * @returns {{ valid: boolean, errors: string[], coveredCases: Set<string>, missingCases: string[] }}
 */
export function verifyShardUnion(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return {
      valid: false,
      errors: ['[Shard Union Error] Invalid manifest object'],
      coveredCases: new Set(),
      missingCases: [],
    };
  }

  const totalShards = Number(manifest.totalShards);
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    errors.push('[Shard Union Error] Manifest must specify totalShards as a positive integer >= 1');
  }

  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
    errors.push('[Shard Union Error] Manifest missing shards array or contains 0 shards');
  }

  if (!Array.isArray(manifest.requiredCaseIds) || manifest.requiredCaseIds.length === 0) {
    errors.push(
      '[Shard Union Error] Manifest missing requiredCaseIds array or contains 0 required cases',
    );
  }

  const shards = Array.isArray(manifest.shards) ? manifest.shards : [];

  if (Number.isInteger(totalShards) && shards.length !== totalShards) {
    errors.push(
      `[Shard Union Error] Manifest specifies totalShards=${totalShards}, but only ${shards.length} shard(s) present`,
    );
  }

  const coveredCases = new Set();
  const seenCaseIds = new Set();
  const reportedDuplicates = new Set();

  for (const shard of shards) {
    const caseIds = shard.caseIds || [];
    for (const cid of caseIds) {
      if (seenCaseIds.has(cid)) {
        if (!reportedDuplicates.has(cid)) {
          errors.push(`Duplicate case ID across shards: ${cid}`);
          reportedDuplicates.add(cid);
        }
      } else {
        seenCaseIds.add(cid);
      }
      coveredCases.add(cid);
    }
  }

  const requiredCaseIds = Array.isArray(manifest.requiredCaseIds) ? manifest.requiredCaseIds : [];
  const missingCases = [];

  for (const reqId of requiredCaseIds) {
    if (!coveredCases.has(reqId)) {
      missingCases.push(reqId);
    }
  }

  if (missingCases.length > 0) {
    errors.push(
      `[Shard Union Failure] Missing ${missingCases.length} required case ID(s) from shard union: ${missingCases.slice(0, 5).join(', ')}${missingCases.length > 5 ? '...' : ''}`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    coveredCases,
    missingCases,
  };
}

export function hasValidReportVersion(report) {
  if (typeof report === 'string') {
    const vMatch = report.match(/version="([^"]+)"/i);
    return Boolean(vMatch && vMatch[1] && vMatch[1].trim() !== '');
  }
  if (report && typeof report === 'object') {
    const v = report.version ?? report.meta?.version;
    if (typeof v === 'string') return v.trim() !== '';
    if (typeof v === 'number') return !isNaN(v);
  }
  return false;
}

/**
 * Validates report schemas.
 *
 * @param {object} reports
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateReportSchemas(reports) {
  const errors = [];
  if (!reports || typeof reports !== 'object') {
    return { valid: false, errors: ['[Schema Error] Reports must be an object'] };
  }

  const requiredReports = [
    'coverage',
    'sast',
    'supplyChain',
    'dast',
    'detectorCorpus',
    'invariantCorpus',
  ];

  for (const req of requiredReports) {
    if (!(req in reports) || reports[req] === undefined || reports[req] === null) {
      errors.push(`[Schema Error] Missing required report: "${req}"`);
    } else if (
      req === 'coverage' &&
      typeof reports[req] !== 'object' &&
      typeof reports[req] !== 'string'
    ) {
      errors.push(`[Schema Error] Invalid report type for "${req}": must be object or XML string`);
    } else if (req !== 'coverage' && typeof reports[req] !== 'object') {
      errors.push(`[Schema Error] Invalid report type for "${req}": must be an object`);
    } else if (!hasValidReportVersion(reports[req])) {
      errors.push(`[Schema Error] Missing or invalid version in "${req}" report`);
    }
  }

  return { valid: errors.length === 0, errors };
}
