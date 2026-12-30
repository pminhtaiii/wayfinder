export const RECOGNIZED_SEVERITY_KEYS = new Set([
  'Critical',
  'High',
  'Medium',
  'Low',
  'Informational',
  'Info',
]);

/**
 * Validates whether counts object contains valid severity counts.
 *
 * @param {any} counts
 * @returns {boolean}
 */
export function hasValidSeverityCounts(counts) {
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    return false;
  }
  if (!Number.isInteger(counts.Critical) || counts.Critical < 0) {
    return false;
  }
  if (!Number.isInteger(counts.High) || counts.High < 0) {
    return false;
  }
  for (const [key, val] of Object.entries(counts)) {
    if (!RECOGNIZED_SEVERITY_KEYS.has(key) || !Number.isInteger(val) || val < 0) {
      return false;
    }
  }
  return true;
}

/**
 * Validates explicit counts object and returns list of error messages.
 *
 * @param {any} counts
 * @param {string} prefix
 * @returns {string[]}
 */
export function validateExplicitCounts(counts, prefix) {
  if (counts === undefined) {
    return [];
  }
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    return [`[${prefix} Error] Explicit counts must be an object`];
  }

  const errors = [];
  for (const [key, val] of Object.entries(counts)) {
    if (!RECOGNIZED_SEVERITY_KEYS.has(key)) {
      errors.push(
        `[${prefix} Error] Unrecognized count key "${key}" in counts. Expected severity keys: Critical, High, Medium, Low, Informational`,
      );
    }
    if (!Number.isInteger(val) || val < 0) {
      errors.push(`[${prefix} Error] Explicit count for "${key}" must be a non-negative integer`);
    }
  }

  if (!('Critical' in counts)) {
    errors.push(
      `[${prefix} Error] Explicit counts must specify non-negative integer for "Critical"`,
    );
  }
  if (!('High' in counts)) {
    errors.push(`[${prefix} Error] Explicit counts must specify non-negative integer for "High"`);
  }

  return errors;
}

/**
 * Evaluates SAST results (Semgrep SARIF or JSON):
 * 0 Critical, 0 High findings. No scanner crashes or errors.
 *
 * @param {object} sastData
 * @returns {{ passed: boolean, errors: string[], counts: object, findings: any[] }}
 */
export function evaluateSast(sastData) {
  const errors = [];
  if (!sastData || typeof sastData !== 'object') {
    return {
      passed: false,
      errors: ['[SAST Error] Invalid SAST report format'],
      counts: { Critical: 0, High: 0, Medium: 0, Low: 0 },
      findings: [],
    };
  }

  // Require scanner execution evidence
  const hasEvidence =
    Array.isArray(sastData.runs) ||
    Array.isArray(sastData.findings) ||
    Array.isArray(sastData.results) ||
    hasValidSeverityCounts(sastData.counts);
  if (!hasEvidence) {
    errors.push(
      '[SAST Error] Missing scanner execution evidence (runs, findings, results, or counts required)',
    );
  }

  // Check scanner execution errors / crash
  if (sastData.errors && Array.isArray(sastData.errors) && sastData.errors.length > 0) {
    errors.push(
      `[SAST Error] Scanner reported execution error(s): ${JSON.stringify(sastData.errors)}`,
    );
  }
  if (sastData.crashed) {
    errors.push('[SAST Error] SAST scanner crashed during execution');
  }

  let criticalCount = 0;
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  const findings = [];

  // Parse SARIF format
  if (Array.isArray(sastData.runs)) {
    for (const run of sastData.runs) {
      const results = run.results || [];
      for (const res of results) {
        findings.push(res);
        const level = (res.level || 'warning').toLowerCase();
        const secSeverity = parseFloat(res.properties?.['security-severity'] || 0);

        if (level === 'error' || secSeverity >= 7.0) {
          if (secSeverity >= 9.0) {
            criticalCount++;
          } else {
            highCount++;
          }
        } else if (level === 'warning' || secSeverity >= 4.0) {
          mediumCount++;
        } else {
          lowCount++;
        }
      }
    }
  } else if (Array.isArray(sastData.findings)) {
    // Direct findings array
    for (const f of sastData.findings) {
      findings.push(f);
      const sev = String(f.severity || '').toLowerCase();
      if (sev.includes('crit')) criticalCount++;
      else if (sev.includes('high') || sev === 'error') highCount++;
      else if (sev.includes('med') || sev === 'warning') mediumCount++;
      else lowCount++;
    }
  } else if (Array.isArray(sastData.results)) {
    // Semgrep JSON results
    for (const r of sastData.results) {
      findings.push(r);
      const sev = String(r.extra?.severity || '').toLowerCase();
      if (sev.includes('crit')) criticalCount++;
      else if (sev.includes('high') || sev === 'error') highCount++;
      else if (sev.includes('med') || sev === 'warning') mediumCount++;
      else lowCount++;
    }
  }

  // Explicit counts validation
  if (sastData.counts !== undefined) {
    errors.push(...validateExplicitCounts(sastData.counts, 'SAST'));
  }

  // If finding objects are present, they are the source of truth for severity counts.
  if (findings.length === 0 && sastData.counts && typeof sastData.counts === 'object') {
    if (typeof sastData.counts.Critical === 'number') criticalCount = sastData.counts.Critical;
    if (typeof sastData.counts.High === 'number') highCount = sastData.counts.High;
    if (typeof sastData.counts.Medium === 'number') mediumCount = sastData.counts.Medium;
    if (typeof sastData.counts.Low === 'number') lowCount = sastData.counts.Low;
  }

  if (criticalCount > 0) {
    errors.push(
      `[SAST Policy Failure] Found ${criticalCount} Critical vulnerability finding(s). Maximum allowed is 0.`,
    );
  }
  if (highCount > 0) {
    errors.push(
      `[SAST Policy Failure] Found ${highCount} High vulnerability finding(s). Maximum allowed is 0.`,
    );
  }

  return {
    passed: errors.length === 0,
    errors,
    counts: {
      Critical: criticalCount,
      High: highCount,
      Medium: mediumCount,
      Low: lowCount,
    },
    findings,
  };
}

/**
 * Evaluates DAST (ZAP & runtime) report:
 * 0 High/Critical findings; exitCode 0; no execution error (code 3);
 * no code 1; no auth failure (401/403); no scanner crash; no timeout;
 * no empty unexpected scope.
 *
 * @param {object} dastData
 * @returns {{ passed: boolean, errors: string[], metrics: object }}
 */
export function evaluateDast(dastData) {
  const errors = [];
  if (!dastData || typeof dastData !== 'object') {
    return {
      passed: false,
      errors: ['[DAST Error] Invalid DAST report format'],
      metrics: {},
    };
  }

  // Check scanner crash
  if (dastData.crashed || dastData.status === 'crash' || dastData.status === 'crashed') {
    errors.push('[DAST Failure] DAST scanner crashed during execution');
  }

  // Check timeout
  if (dastData.timedOut || dastData.status === 'timeout' || dastData.status === 'timed_out') {
    errors.push('[DAST Failure] DAST execution timed out (timeout)');
  }

  // Check exit code
  let exitCode = null;
  if (dastData.exitCode === undefined || dastData.exitCode === null) {
    errors.push('Missing exitCode in DAST report');
  } else {
    exitCode = Number(dastData.exitCode);
    if (isNaN(exitCode)) {
      errors.push(`[DAST Failure] Invalid exitCode in DAST report: ${dastData.exitCode}`);
    } else if (exitCode === 1) {
      errors.push('[DAST Failure] ZAP / DAST scanner exited with code 1 (failure)');
    } else if (exitCode === 3) {
      errors.push('[DAST Failure] ZAP execution error (exit code 3)');
    } else if (exitCode !== 0 && exitCode !== 2) {
      errors.push(`[DAST Failure] DAST scanner exited with non-zero exit code: ${exitCode}`);
    }
  }

  // Require execution evidence
  const hasExecutionEvidence =
    dastData.exitCode !== undefined &&
    dastData.exitCode !== null &&
    (Array.isArray(dastData.findings) || hasValidSeverityCounts(dastData.counts));
  if (!hasExecutionEvidence) {
    errors.push('[DAST Error] Missing scanner execution evidence (findings or counts required)');
  }

  // Check auth failures (unexpected 401/403)
  if (
    dastData.authFailure === true ||
    dastData.hasAuthFailure === true ||
    (typeof dastData.authErrors === 'number' && dastData.authErrors > 0)
  ) {
    errors.push('[DAST Failure] Scanner encountered authentication failure (unexpected 401/403)');
  }

  // Check test scope
  const endpointsChecked =
    dastData.endpointsChecked !== undefined
      ? Number(dastData.endpointsChecked)
      : dastData.routesChecked !== undefined
        ? Number(dastData.routesChecked)
        : dastData.totalTests !== undefined
          ? Number(dastData.totalTests)
          : null;

  if (endpointsChecked === null) {
    errors.push(
      '[DAST Failure] Unknown test scope: endpointsChecked, routesChecked, or totalTests must be specified',
    );
  } else if (!Number.isInteger(endpointsChecked) || endpointsChecked <= 0) {
    errors.push('[DAST Failure] Empty unexpected test scope: 0 endpoints/routes checked');
  }

  // Check findings for High / Critical
  let criticalCount = 0;
  let highCount = 0;
  const rawFindings = Array.isArray(dastData.findings) ? dastData.findings : [];

  for (const f of rawFindings) {
    const sev = String(f.severity || '').toLowerCase();
    if (sev.includes('crit')) criticalCount++;
    else if (sev.includes('high') || sev === 'error') highCount++;
  }

  // Explicit counts validation
  if (dastData.counts !== undefined) {
    errors.push(...validateExplicitCounts(dastData.counts, 'DAST'));
  }

  // If finding objects are present, they are the source of truth for severity counts.
  if (rawFindings.length === 0 && dastData.counts && typeof dastData.counts === 'object') {
    if (typeof dastData.counts.Critical === 'number') criticalCount = dastData.counts.Critical;
    if (typeof dastData.counts.High === 'number') highCount = dastData.counts.High;
  }

  if (criticalCount > 0) {
    errors.push(`[DAST Policy Failure] Found ${criticalCount} Critical vulnerability finding(s).`);
  }
  if (highCount > 0) {
    errors.push(`[DAST Policy Failure] Found ${highCount} High vulnerability finding(s).`);
  }

  return {
    passed: errors.length === 0,
    errors,
    metrics: {
      exitCode,
      endpointsChecked: Number.isInteger(endpointsChecked) ? endpointsChecked : 0,
      criticalCount,
      highCount,
    },
  };
}
