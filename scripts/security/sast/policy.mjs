import { existsSync, readFileSync } from 'node:fs';

export const NON_BYPASSABLE_RULES = new Set([
  'no-llm-in-guardrails',
  'no-unshielded-tool-execution',
]);

function isProtectedFinding(finding) {
  const isHardRule = NON_BYPASSABLE_RULES.has(finding.ruleId);
  const isBlockingSeverity = ['CRITICAL', 'HIGH', 'ERROR'].includes(
    String(finding.severity || '').toUpperCase(),
  );
  return isHardRule || isBlockingSeverity;
}

/**
 * Validates whether a string is a valid ISO 8601 representation.
 */
export function isValidIso8601(dateStr) {
  if (typeof dateStr !== 'string' || dateStr.trim() === '') return false;
  const isoRegex = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}(:\d{2})?)?)?$/i;
  if (!isoRegex.test(dateStr.trim())) return false;
  const d = new Date(dateStr.trim());
  return !isNaN(d.getTime());
}

/**
 * Validates an individual baseline finding record.
 */
export function validateBaselineFinding(finding, index = 0) {
  const errors = [];
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    return { valid: false, errors: [`Baseline finding [${index}] must be an object`] };
  }

  if (typeof finding.ruleId !== 'string' || finding.ruleId.trim() === '') {
    errors.push(`Baseline finding [${index}] missing required field: ruleId`);
  }
  const filePath = finding.file || finding.path;
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    errors.push(`Baseline finding [${index}] missing required field: file`);
  }
  if (
    finding.line !== undefined &&
    finding.line !== null &&
    (typeof finding.line !== 'number' || finding.line < 1 || !Number.isInteger(finding.line))
  ) {
    errors.push(`Baseline finding [${index}] field 'line' must be a positive integer`);
  }

  const ruleId = typeof finding.ruleId === 'string' ? finding.ruleId.trim() : '';
  if (NON_BYPASSABLE_RULES.has(ruleId)) {
    errors.push(
      `[Non-Bypassable Rule Violation] Baseline finding [${index}] targets non-bypassable rule '${ruleId}' which cannot be baselined`,
    );
  }

  const severity = finding.severity ? String(finding.severity).toUpperCase() : null;
  if (severity && ['CRITICAL', 'HIGH', 'ERROR'].includes(severity)) {
    errors.push(
      `[Non-Bypassable Rule Violation] Baseline finding [${index}] targets non-bypassable severity '${severity}' which cannot be baselined`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validates the structure and entries of a baseline findings document.
 */
export function validateBaselineSchema(baselineData, options = {}) {
  void options;
  const errors = [];
  let data = baselineData;

  if (typeof data === 'string') {
    if (!existsSync(data)) {
      return { valid: false, errors: [`Baseline file does not exist: ${data}`], findings: [] };
    }
    try {
      data = JSON.parse(readFileSync(data, 'utf8'));
    } catch (err) {
      return {
        valid: false,
        errors: [`Failed to parse baseline JSON file: ${err.message}`],
        findings: [],
      };
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, errors: ['Baseline root must be an object'], findings: [] };
  }

  if (typeof data.version !== 'string' || data.version.trim() === '') {
    errors.push("Baseline missing required 'version' string");
  }

  if (!Array.isArray(data.findings)) {
    errors.push("Baseline missing required 'findings' array");
    return { valid: false, errors, findings: [] };
  }

  const validatedFindings = [];
  for (let i = 0; i < data.findings.length; i++) {
    const fRes = validateBaselineFinding(data.findings[i], i);
    if (!fRes.valid) {
      errors.push(...fRes.errors);
    } else {
      validatedFindings.push(data.findings[i]);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    findings: validatedFindings,
  };
}

export const REQUIRED_EXCEPTION_FIELDS = [
  'id',
  'ruleId',
  'file',
  'owner',
  'rationale',
  'compensatingControl',
  'expiresAt',
];

/**
 * Validates a single exception against schema, expiration, and non-bypassable constraints.
 */
export function validateException(exception, options = {}) {
  const errors = [];
  const currentDate = options.currentDate ? new Date(options.currentDate) : new Date();
  const maxDurationDays = options.maxDurationDays ?? 30;

  if (!exception || typeof exception !== 'object' || Array.isArray(exception)) {
    return { valid: false, errors: ['Exception entry must be a valid object'] };
  }

  // 1. Required fields check
  for (const field of REQUIRED_EXCEPTION_FIELDS) {
    if (typeof exception[field] !== 'string' || exception[field].trim() === '') {
      errors.push(`Exception missing required field: ${field}`);
    }
  }

  // 2. Non-bypassable rule checks
  const ruleId = typeof exception.ruleId === 'string' ? exception.ruleId.trim() : '';
  if (NON_BYPASSABLE_RULES.has(ruleId)) {
    errors.push(
      `[Non-Bypassable Rule Violation] Non-bypassable rule '${ruleId}' cannot be suppressed by an exception and cannot be bypassed`,
    );
  }

  const severity = exception.severity ? String(exception.severity).toUpperCase() : null;
  if (severity && ['CRITICAL', 'HIGH', 'ERROR'].includes(severity)) {
    errors.push(
      `[Non-Bypassable Rule Violation] Non-bypassable rule or High/Critical/Error finding cannot be suppressed by exception and cannot be bypassed (${severity})`,
    );
  }

  // 3. Optional line and fingerprint validation
  const exLine = exception.line ?? exception.startLine;
  if (exLine !== undefined && exLine !== null) {
    if (typeof exLine !== 'number' || exLine < 1 || !Number.isInteger(exLine)) {
      errors.push("Exception field 'line' (or 'startLine') must be a positive integer");
    }
  }

  if (exception.fingerprint !== undefined && exception.fingerprint !== null) {
    if (typeof exception.fingerprint !== 'string' || exception.fingerprint.trim() === '') {
      errors.push("Exception field 'fingerprint' must be a non-empty string");
    }
  }

  // 4. Date & Duration checks
  let createdDate = null;
  if (exception.createdAt !== undefined && exception.createdAt !== null) {
    if (!isValidIso8601(exception.createdAt)) {
      errors.push(`createdAt must be a valid ISO 8601 date string, got: ${exception.createdAt}`);
    } else {
      createdDate = new Date(exception.createdAt);
    }
  } else {
    createdDate = currentDate;
  }

  let expiryDate = null;
  if (exception.expiresAt) {
    if (!isValidIso8601(exception.expiresAt)) {
      errors.push(`expiresAt must be a valid ISO 8601 date string, got: ${exception.expiresAt}`);
    } else {
      expiryDate = new Date(exception.expiresAt);
    }
  }

  if (createdDate && expiryDate && !isNaN(createdDate.getTime()) && !isNaN(expiryDate.getTime())) {
    const durationMs = expiryDate.getTime() - createdDate.getTime();
    const maxDurationMs = maxDurationDays * 24 * 60 * 60 * 1000;

    if (durationMs > maxDurationMs) {
      const durationDays = Math.ceil(durationMs / (24 * 60 * 60 * 1000));
      errors.push(
        `Exception duration (${durationDays} days) exceeds maximum allowed ${maxDurationDays} days (expiresAt - createdAt > 30 days)`,
      );
    }

    if (exception.createdAt && durationMs < 0) {
      errors.push('Exception expiresAt cannot be earlier than createdAt');
    }

    if (expiryDate.getTime() < currentDate.getTime()) {
      errors.push(
        `[Exception Expired] Exception '${exception.id || 'unknown'}' for rule '${ruleId}' expired at ${exception.expiresAt}`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validates an exceptions collection (document or array) against schema.
 */
export function validateExceptionsSchema(exceptionsData, options = {}) {
  const errors = [];
  let data = exceptionsData;

  if (typeof data === 'string') {
    if (!existsSync(data)) {
      return { valid: false, errors: [`Exceptions file does not exist: ${data}`], exceptions: [] };
    }
    try {
      data = JSON.parse(readFileSync(data, 'utf8'));
    } catch (err) {
      return {
        valid: false,
        errors: [`Failed to parse exceptions JSON file: ${err.message}`],
        exceptions: [],
      };
    }
  }

  let list = [];
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object') {
    if (typeof data.version !== 'string' || data.version.trim() === '') {
      errors.push("Exceptions schema missing required 'version' string");
    }
    if (!Array.isArray(data.exceptions)) {
      errors.push("Exceptions schema missing required 'exceptions' array");
      return { valid: false, errors, exceptions: [] };
    }
    list = data.exceptions;
  } else {
    return { valid: false, errors: ['Exceptions root must be an object or array'], exceptions: [] };
  }

  const validExceptions = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const valRes = validateException(item, options);
    if (!valRes.valid) {
      for (const err of valRes.errors) {
        errors.push(`Exception[${i}] (${item?.id || 'unnamed'}): ${err}`);
      }
    } else {
      validExceptions.push(item);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    exceptions: validExceptions,
  };
}

/**
 * Evaluates findings against baseline and exceptions with fail-closed rules.
 */
export function evaluateFindings(findings = [], options = {}) {
  const currentDate = options.currentDate ? new Date(options.currentDate) : new Date();
  const errors = [];

  let baselineList = [];
  if (options.baseline !== undefined && options.baseline !== null) {
    if (Array.isArray(options.baseline)) {
      baselineList = options.baseline;
      for (let i = 0; i < baselineList.length; i++) {
        const bRes = validateBaselineFinding(baselineList[i], i);
        if (!bRes.valid) errors.push(...bRes.errors);
      }
    } else {
      const bRes = validateBaselineSchema(options.baseline, options);
      if (!bRes.valid) errors.push(...bRes.errors);
      baselineList = bRes.findings || [];
    }
  }

  let exceptionList = [];
  if (options.exceptions !== undefined && options.exceptions !== null) {
    const exRes = validateExceptionsSchema(options.exceptions, { currentDate, ...options });
    if (!exRes.valid) {
      errors.push(...exRes.errors);
    }
    if (Array.isArray(options.exceptions)) {
      exceptionList = options.exceptions;
    } else if (options.exceptions && Array.isArray(options.exceptions.exceptions)) {
      exceptionList = options.exceptions.exceptions;
    } else {
      exceptionList = exRes.exceptions || [];
    }
  }

  let baselinedCount = 0;
  let exceptedCount = 0;
  const unbaselined = [];
  const usedExceptionIds = new Set();
  const usedExceptions = new Set();

  for (const finding of findings) {
    const findingFile = finding.file.replaceAll('\\', '/');

    // 1. Check baseline
    const inBaseline = baselineList.some((b) => {
      const bFile = (b.file || b.path || '').replaceAll('\\', '/');
      const fileMatches =
        bFile === findingFile || (bFile.length > 0 && findingFile.endsWith('/' + bFile));
      const ruleMatches =
        b.ruleId === finding.ruleId ||
        finding.ruleId.endsWith('.' + b.ruleId) ||
        b.ruleId.endsWith('.' + finding.ruleId);
      const lineMatches = b.line === undefined || b.line === null || b.line === finding.startLine;
      return ruleMatches && fileMatches && lineMatches;
    });

    if (inBaseline) {
      if (isProtectedFinding(finding)) {
        errors.push(
          `[Non-Bypassable Rule Violation] Non-bypassable rule or High/Critical/Error finding ${finding.ruleId} (${finding.severity}) in ${finding.file}:${finding.startLine} cannot be baselined`,
        );
        unbaselined.push(finding);
        continue;
      }
      baselinedCount += 1;
      continue;
    }

    // 2. Check exceptions
    const matchingException = exceptionList.find((ex) => {
      if (usedExceptions.has(ex) || (ex.id && usedExceptionIds.has(ex.id))) {
        return false;
      }

      const ruleMatches =
        ex.ruleId === finding.ruleId ||
        finding.ruleId.endsWith('.' + ex.ruleId) ||
        ex.ruleId.endsWith('.' + finding.ruleId);
      if (!ruleMatches) return false;

      const exFile = (ex.file || ex.path || '').replaceAll('\\', '/');
      const fileMatches =
        exFile === findingFile || (exFile.length > 0 && findingFile.endsWith('/' + exFile));
      if (!fileMatches) return false;

      const exLine = ex.line ?? ex.startLine;
      if (exLine !== undefined && exLine !== null && exLine !== finding.startLine) {
        return false;
      }

      if (
        ex.fingerprint !== undefined &&
        ex.fingerprint !== null &&
        ex.fingerprint !== finding.fingerprint
      ) {
        return false;
      }

      return true;
    });

    if (matchingException) {
      usedExceptions.add(matchingException);
      if (matchingException.id) {
        usedExceptionIds.add(matchingException.id);
      }

      // Non-bypassable rules and high/critical/error severities
      if (isProtectedFinding(finding)) {
        errors.push(
          `[Non-Bypassable Rule Violation] Non-bypassable rule or High/Critical/Error finding ${finding.ruleId} (${finding.severity}) in ${finding.file}:${finding.startLine} cannot be bypassed by exception ${matchingException.id || 'N/A'}`,
        );
        unbaselined.push(finding);
        continue;
      }

      // Expired exceptions
      if (matchingException.expiresAt) {
        const expiryDate = new Date(matchingException.expiresAt);
        if (isNaN(expiryDate.getTime()) || expiryDate.getTime() < currentDate.getTime()) {
          errors.push(
            `[Exception Expired] Expired exception ${matchingException.id || 'unknown'} for rule ${finding.ruleId} expired at ${matchingException.expiresAt}`,
          );
          unbaselined.push(finding);
          continue;
        }
      }

      exceptedCount += 1;
      continue;
    }

    // Unbaselined finding
    unbaselined.push(finding);
    errors.push(
      `[SAST Violation] ${finding.ruleId} (${finding.severity}) at ${finding.file}:${finding.startLine}: ${finding.message}`,
    );
  }

  const passed = unbaselined.length === 0 && errors.length === 0;

  return {
    passed,
    totalFindings: findings.length,
    unbaselinedCount: unbaselined.length,
    baselinedCount,
    exceptedCount,
    errors,
    unbaselinedFindings: unbaselined,
  };
}
