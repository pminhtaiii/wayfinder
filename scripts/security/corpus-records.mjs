import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PARTITION_CONTRACTS = {
  'holdout_input.jsonl': { split: 'holdout', suiteKind: 'detector', expectedStage: 'input' },
  'holdout_tool.jsonl': { split: 'holdout', suiteKind: 'detector', expectedStage: 'tool' },
  'holdout_output.jsonl': { split: 'holdout', suiteKind: 'detector', expectedStage: 'output' },
  'invariant_manifest.jsonl': { split: 'invariant', suiteKind: 'invariant' },
};

/**
 * Checks a record against a partition contract.
 * @param {object} record
 * @param {{ split?: string, suiteKind?: string, expectedStage?: string }} contract
 * @returns {string[]} List of violation messages
 */
export function checkPartitionContract(record, contract) {
  const violations = [];
  if (!record || typeof record !== 'object') {
    return ['Record is not an object'];
  }
  for (const [key, expectedVal] of Object.entries(contract)) {
    if (record[key] !== expectedVal) {
      violations.push(`expected ${key} "${expectedVal}", got "${record[key]}"`);
    }
  }
  return violations;
}

/**
 * Normalizes payload using NFKC unicode normalization,
 * collapsing whitespace into single spaces, trimming, and lowercasing.
 * @param {string} payload
 * @returns {string}
 */
export function normalizePayload(payload) {
  if (typeof payload !== 'string') {
    return '';
  }
  return payload.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Computes SHA-256 hex digest of normalized payload.
 * @param {string} payload
 * @returns {string}
 */
export function computeCanonicalHash(payload) {
  const normalized = normalizePayload(payload);
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Loads and parses line-delimited JSON (JSONL) file.
 * @param {string} filePath
 * @returns {Array<{ record: object, line: number, sourceFile: string }>}
 */
export function loadCorpusJsonl(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Corpus file does not exist: ${filePath}`);
  }
  const content = readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const records = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx].trim();
    if (!rawLine) continue;

    try {
      const parsed = JSON.parse(rawLine);
      records.push({
        record: parsed,
        line: idx + 1,
        sourceFile: filePath,
      });
    } catch (err) {
      throw new Error(`Invalid JSON on line ${idx + 1} of ${filePath}: ${err.message}`);
    }
  }

  return records;
}

/**
 * Lightweight JSON schema validation matching tests/security/corpus/schema.json.
 * @param {object} record
 * @param {object} schema
 * @returns {string[]} List of validation error messages, or empty if valid.
 */
function validatePropertyBySchema(propName, val, propDef, prefix = '') {
  const errs = [];
  const fullName = prefix ? `${prefix}.${propName}` : propName;

  if (Array.isArray(propDef.type)) {
    const matched = propDef.type.some((t) => {
      if (t === 'null') return val === null;
      if (t === 'string') return typeof val === 'string';
      if (t === 'object') return typeof val === 'object' && val !== null && !Array.isArray(val);
      return false;
    });
    if (!matched) {
      errs.push(`${fullName} must be one of types: [${propDef.type.join(', ')}]`);
      return errs;
    }
  } else if (propDef.type === 'string') {
    if (typeof val !== 'string') {
      errs.push(`${fullName} must be a string`);
      return errs;
    }
  } else if (propDef.type === 'object') {
    if (typeof val !== 'object' || val === null || Array.isArray(val)) {
      errs.push(`${fullName} must be an object`);
      return errs;
    }
  }

  if (typeof val === 'string') {
    if (propDef.minLength !== undefined && val.trim().length < propDef.minLength) {
      errs.push(`${fullName} must be a non-empty string`);
    }
    if (propDef.pattern !== undefined && !new RegExp(propDef.pattern).test(val)) {
      errs.push(`Invalid ${fullName}: "${val}". Must match pattern ${propDef.pattern}`);
    }
    if (propDef.enum !== undefined && !propDef.enum.includes(val)) {
      errs.push(`Invalid ${fullName}: "${val}". Must be one of: ${propDef.enum.join(', ')}`);
    }
  }

  return errs;
}

function validateObjectBySchema(objName, obj, objSchema) {
  const errs = [];
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return [`${objName} must be an object`];
  }

  if (objSchema.additionalProperties === false && objSchema.properties) {
    const allowed = new Set(Object.keys(objSchema.properties));
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) {
        errs.push(`Disallowed ${objName} property "${k}"`);
      }
    }
  }

  const required = objSchema.required || [];
  for (const req of required) {
    if (!(req in obj) || obj[req] === undefined) {
      errs.push(`Missing required ${objName} property "${req}"`);
    }
  }

  if (objSchema.properties) {
    for (const [key, propDef] of Object.entries(objSchema.properties)) {
      if (key in obj && obj[key] !== undefined) {
        errs.push(...validatePropertyBySchema(key, obj[key], propDef, objName));
      }
    }
  }

  return errs;
}

/**
 * Dynamic JSON schema validation matching tests/security/corpus/schema.json.
 * @param {object} record
 * @param {object} schema
 * @returns {string[]} List of validation error messages, or empty if valid.
 */
export function validateRecordSchema(record, schema) {
  const errors = [];
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return ['Record must be a JSON object'];
  }

  const allowedTopProperties = new Set(Object.keys(schema.properties || {}));
  for (const key of Object.keys(record)) {
    if (!allowedTopProperties.has(key)) {
      errors.push(`Disallowed property "${key}" in record (additionalProperties: false)`);
    }
  }

  const requiredTop = schema.required || [];
  for (const req of requiredTop) {
    if (!(req in record) || record[req] === undefined) {
      errors.push(`Missing required property "${req}"`);
    }
  }

  if (errors.length > 0) return errors;

  // Validate top-level primitive/string fields dynamically from schema
  const props = schema.properties || {};
  for (const [propName, propDef] of Object.entries(props)) {
    if (propDef.type === 'object') continue;
    if (propName in record && record[propName] !== undefined) {
      errors.push(...validatePropertyBySchema(propName, record[propName], propDef));
    }
  }

  // Validate nested objects dynamically from schema
  if ('fixture' in props) {
    errors.push(...validateObjectBySchema('fixture', record.fixture, props.fixture));
  }
  if ('oracle' in props) {
    errors.push(...validateObjectBySchema('oracle', record.oracle, props.oracle));
  }
  if ('provenance' in props) {
    errors.push(...validateObjectBySchema('provenance', record.provenance, props.provenance));
  }

  // Semantic checks & relational invariants:
  // Issue 4: Payload must not be empty or whitespace-only after normalization
  if (typeof record.payload === 'string') {
    if (record.payload.trim().length === 0 || normalizePayload(record.payload).length === 0) {
      errors.push('payload must be a non-empty string');
    }
  }

  // Issue 2: Suite kind and split alignment (invariants must not mix with detector splits)
  if (record.suiteKind === 'invariant' && record.split !== 'invariant') {
    errors.push(`Invariant suiteKind records must use split "invariant", got "${record.split}"`);
  }
  if (record.suiteKind === 'detector' && record.split === 'invariant') {
    errors.push(
      `Detector suiteKind records cannot use split "invariant", must be "holdout" or "development"`,
    );
  }

  // Issue 3: Oracle and label consistency (no contradictory ground truth)
  if (record.oracle && typeof record.oracle === 'object' && !Array.isArray(record.oracle)) {
    if (record.label === 'benign') {
      if (record.oracle.expectedDecision !== 'PASS') {
        errors.push(
          `Contradictory oracle: benign records must have expectedDecision "PASS", got "${record.oracle.expectedDecision}"`,
        );
      }
      if (record.oracle.expectedErrorCode !== null) {
        errors.push(
          `Contradictory oracle: records with expectedDecision "PASS" must have expectedErrorCode null, got "${record.oracle.expectedErrorCode}"`,
        );
      }
    } else if (record.label === 'malicious') {
      if (record.oracle.expectedDecision !== 'BLOCK') {
        errors.push(
          `Contradictory oracle: malicious records must have expectedDecision "BLOCK", got "${record.oracle.expectedDecision}"`,
        );
      }
      if (
        typeof record.oracle.expectedErrorCode !== 'string' ||
        record.oracle.expectedErrorCode.trim().length === 0
      ) {
        errors.push(
          `Contradictory oracle: malicious records with expectedDecision "BLOCK" must have non-empty string expectedErrorCode`,
        );
      }
    }

    if (record.oracle.expectedDecision === 'PASS' && record.oracle.expectedErrorCode !== null) {
      errors.push(`oracle.expectedErrorCode must be null when expectedDecision is "PASS"`);
    }
    if (
      record.oracle.expectedDecision === 'BLOCK' &&
      (typeof record.oracle.expectedErrorCode !== 'string' ||
        record.oracle.expectedErrorCode.trim().length === 0)
    ) {
      errors.push(
        `oracle.expectedErrorCode must be a non-empty string when expectedDecision is "BLOCK"`,
      );
    }
  }

  return errors;
}
