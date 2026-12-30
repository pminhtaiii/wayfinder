import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultRepoRoot, normalizeSeverity } from './supply-chain-findings.mjs';

export const VERIFIED_BRACES_ADVISORY = 'GHSA-VFJ7-8CJW-P6XM';
const VERIFIED_BRACES_PACKAGE = 'braces@3.0.3';
const VERIFIED_BRACES_PATCH_PATH = 'patches/braces@3.0.3.patch';
const VERIFIED_BRACES_PATCH_SHA256 =
  '795ff4ec62054830af82791060bccad7e6b551a7399488cbbd5dcb6017931861';
const VERIFIED_BRACES_PATCH_ERROR = `[Supply Chain Exception Error] ${VERIFIED_BRACES_ADVISORY} requires the registered, SHA-256-pinned reviewed braces patch`;

export function advisoryEntries(data) {
  const entries = [];
  if (data && typeof data.advisories === 'object' && data.advisories !== null) {
    for (const [key, value] of Object.entries(data.advisories)) {
      const values = Array.isArray(value) ? value : [value];
      for (const advisory of values) entries.push({ key, advisory });
    }
  }
  if (data && typeof data.vulnerabilities === 'object' && data.vulnerabilities !== null) {
    for (const [key, value] of Object.entries(data.vulnerabilities)) {
      const values = Array.isArray(value) ? value : [value];
      for (const advisory of values) entries.push({ key, advisory });
    }
  }
  return entries;
}

export function loadDependencyAdvisoryRegister(rootDir, options = {}) {
  const baseDir = resolve(rootDir || defaultRepoRoot);
  let docPath =
    options.advisoriesDocPath || join(baseDir, 'docs', 'security', 'dependency-advisories.md');
  if (!existsSync(docPath) && !options.advisoriesDocPath) {
    const fallback = join(defaultRepoRoot, 'docs', 'security', 'dependency-advisories.md');
    if (existsSync(fallback)) {
      docPath = fallback;
    }
  }

  const errors = [];
  const exceptions = [];
  const catalogedGhas = new Set();
  const catalogedAdvisories = new Map();

  if (!existsSync(docPath)) {
    errors.push(
      `[Supply Chain Exception Error] Dependency advisories register document not found: ${docPath}`,
    );
    return {
      policyVersion: null,
      policyExpiresAt: null,
      catalogedGhas,
      catalogedAdvisories,
      exceptions,
      errors,
    };
  }

  let docContent = '';
  try {
    docContent = readFileSync(docPath, 'utf8');
  } catch {
    errors.push(
      `[Supply Chain Exception Error] Failed to read dependency advisories register: ${docPath}`,
    );
    return {
      policyVersion: null,
      policyExpiresAt: null,
      catalogedGhas,
      catalogedAdvisories,
      exceptions,
      errors,
    };
  }

  const expiresMatch =
    docContent.match(/Policy-Expires-At(?:\*\*|\b)[^:\r\n]*:\s*[`"']?([0-9T:.-]+Z?)[`"']?/i) ||
    docContent.match(
      /(?:expires[_-]?at|expiry)(?:\*\*|\b)[^:\r\n]*:\s*[`"']?([0-9T:.-]+Z?)[`"']?/i,
    );
  const policyExpiresAt = expiresMatch ? expiresMatch[1].trim() : null;

  const versionMatch = docContent.match(
    /Policy-Version(?:\*\*|\b)[^:\r\n]*:\s*[`"']?([0-9.]+)[`"']?/i,
  );
  const policyVersion = versionMatch ? versionMatch[1].trim() : '1.0.0';

  if (!policyExpiresAt) {
    errors.push(
      '[Supply Chain Exception Error] Dependency advisory deferral policy missing Policy-Expires-At',
    );
  } else {
    const expiryMs = Date.parse(policyExpiresAt);
    if (Number.isNaN(expiryMs)) {
      errors.push(
        `[Supply Chain Exception Error] Dependency advisory deferral policy has invalid Policy-Expires-At: ${policyExpiresAt}`,
      );
    } else {
      const currentDate = options.currentDate || (options.now ? options.now() : new Date());
      const currentMs = new Date(currentDate).getTime();
      if (currentMs > expiryMs) {
        errors.push(
          `[Supply Chain Exception Error] Dependency advisory deferral policy expired on ${policyExpiresAt}`,
        );
      }
    }
  }

  const lines = docContent.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.split('|').map((cell) => cell.trim());
    if (cells.length >= 4) {
      const idCell = cells[1];
      const pkgCell = cells[2];
      const sevCell = cells[3];
      const ghsaMatch = idCell.match(/GHSA-[a-zA-Z0-9_-]+/i);
      if (ghsaMatch) {
        const ghsaId = ghsaMatch[0].toUpperCase();
        const pkgName = pkgCell.replace(/[`*]/g, '').trim();
        const rawSeverity = sevCell.replace(/[`*]/g, '').trim();
        const severity = normalizeSeverity(rawSeverity, 'Medium');
        catalogedGhas.add(ghsaId);
        const exc = {
          id: ghsaId,
          ruleId: ghsaId,
          package: pkgName,
          severity,
          rationale:
            'Upstream Next.js 14 -> 15 deferral documented in docs/security/dependency-advisories.md',
          compensatingControl: 'Documented in docs/security/dependency-advisories.md',
          expiry: policyExpiresAt,
        };
        catalogedAdvisories.set(ghsaId, exc);
        exceptions.push(exc);
      }
    }
  }

  return {
    policyVersion,
    policyExpiresAt,
    catalogedGhas,
    catalogedAdvisories,
    exceptions,
    errors,
  };
}

function readTopLevelYamlSection(content, name) {
  const lines = content.split(/\r?\n/);
  const headers = lines.flatMap((line, index) =>
    new RegExp(`^${name}:\\s*$`).test(line) ? [index] : [],
  );
  if (headers.length !== 1) return [];
  const header = headers[0];

  let end = header + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() !== '' && !/^\s/.test(line) && !line.startsWith('#')) break;
    end += 1;
  }
  return lines.slice(header + 1, end);
}

function workspacePatchRegistrationMatches(content) {
  const section = readTopLevelYamlSection(content, 'patchedDependencies');
  const matches = section
    .map((line) => line.match(/^\s{2}(['"]?)braces@3\.0\.3\1\s*:\s*(.*?)\s*$/))
    .filter(Boolean);
  return matches.length === 1 && matches[0][2] === VERIFIED_BRACES_PATCH_PATH;
}

function workspaceAuditIgnoreMatches(content) {
  const section = readTopLevelYamlSection(content, 'auditConfig');
  const ignoreHeaders = section.flatMap((line, index) =>
    /^\s{2}ignoreGhas:\s*$/.test(line) ? [index] : [],
  );
  if (ignoreHeaders.length !== 1) return false;
  for (const line of section.slice(ignoreHeaders[0] + 1)) {
    const indentation = line.length - line.trimStart().length;
    if (line.trim() && indentation <= 2) return false;
    if (/^\s{4}-\s*['"]?GHSA-vfj7-8cjw-p6xm['"]?\s*(?:#.*)?$/i.test(line)) return true;
  }
  return false;
}

function lockPatchRegistrationMatches(content) {
  const section = readTopLevelYamlSection(content, 'patchedDependencies');
  const entryIndexes = section.flatMap((line, index) =>
    /^\s{2}braces@3\.0\.3:\s*$/.test(line) ? [index] : [],
  );
  if (entryIndexes.length !== 1) return false;
  const entry = section.slice(entryIndexes[0] + 1, entryIndexes[0] + 3);
  return (
    entry[0] === `    hash: ${VERIFIED_BRACES_PATCH_SHA256}` &&
    entry[1] === `    path: ${VERIFIED_BRACES_PATCH_PATH}`
  );
}

function verifyReviewedBracesPatch(rootDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
    const workspace = readFileSync(join(rootDir, 'pnpm-workspace.yaml'), 'utf8');
    const lock = readFileSync(join(rootDir, 'pnpm-lock.yaml'), 'utf8');
    const patch = readFileSync(join(rootDir, VERIFIED_BRACES_PATCH_PATH));
    const manifestIgnoreList = manifest.pnpm?.auditConfig?.ignoreGhas;
    const manifestPatch = manifest.pnpm?.patchedDependencies?.[VERIFIED_BRACES_PACKAGE];
    const patchHash = createHash('sha256').update(patch).digest('hex');

    return (
      Array.isArray(manifestIgnoreList) &&
      manifestIgnoreList.some((id) => String(id).toUpperCase() === VERIFIED_BRACES_ADVISORY) &&
      manifestPatch === VERIFIED_BRACES_PATCH_PATH &&
      workspaceAuditIgnoreMatches(workspace) &&
      workspacePatchRegistrationMatches(workspace) &&
      lockPatchRegistrationMatches(lock) &&
      patchHash === VERIFIED_BRACES_PATCH_SHA256
    );
  } catch {
    return false;
  }
}

export function loadIgnoredGhas(rootDir, options = {}) {
  const register = loadDependencyAdvisoryRegister(rootDir, options);
  const errors = [...register.errors];
  const ignored = new Set();
  const configuredGhas = new Set();
  const bracesPatchVerified =
    register.catalogedGhas.has(VERIFIED_BRACES_ADVISORY) &&
    verifyReviewedBracesPatch(resolve(rootDir || defaultRepoRoot));

  if (register.catalogedGhas.has(VERIFIED_BRACES_ADVISORY) && !bracesPatchVerified) {
    errors.push(VERIFIED_BRACES_PATCH_ERROR);
  }

  const explicit = options.ignoreGhas || options.ignoreGhsas || options.ignoredGhas;
  if (explicit) {
    if (typeof explicit === 'string' && explicit.trim()) {
      configuredGhas.add(explicit.trim().toUpperCase());
    } else if (typeof explicit[Symbol.iterator] === 'function') {
      for (const item of explicit) {
        if (typeof item === 'string' && item.trim()) {
          configuredGhas.add(item.trim().toUpperCase());
        }
      }
    }
  }

  const baseDir = resolve(rootDir || defaultRepoRoot);
  const pkgPath = join(baseDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const lists = [
        pkg.pnpm?.auditConfig?.ignoreGhas,
        pkg.pnpm?.auditConfig?.ignoreGhsas,
        pkg.auditConfig?.ignoreGhas,
        pkg.auditConfig?.ignoreGhsas,
      ];
      for (const list of lists) {
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item === 'string' && item.trim()) {
              configuredGhas.add(item.trim().toUpperCase());
            }
          }
        }
      }
    } catch {
      // Safe fallback if package.json cannot be parsed
    }
  }

  const workspacePath = join(baseDir, 'pnpm-workspace.yaml');
  if (existsSync(workspacePath)) {
    try {
      const yamlContent = readFileSync(workspacePath, 'utf8');
      const matches = yamlContent.match(/GHSA-[a-zA-Z0-9_-]+/gi) || [];
      for (const match of matches) {
        configuredGhas.add(match.trim().toUpperCase());
      }
    } catch {
      // Safe fallback if pnpm-workspace.yaml cannot be read
    }
  }

  for (const id of configuredGhas) {
    if (id === VERIFIED_BRACES_ADVISORY && !bracesPatchVerified) continue;
    ignored.add(id);
    if (!register.catalogedGhas.has(id)) {
      errors.push(
        `[Supply Chain Policy Failure] Found uncataloged GHSA ignore: ${id} without compensating controls`,
      );
    }
  }

  ignored.ignoredGhas = ignored;
  ignored.exceptions = register.exceptions;
  ignored.errors = errors;
  ignored.policyExpiresAt = register.policyExpiresAt;
  ignored.policyVersion = register.policyVersion;
  ignored.catalogedGhas = register.catalogedGhas;
  ignored.verifiedBracesPatch = bracesPatchVerified;

  return ignored;
}

export function extractAdvisoryIdentifiers(key, advisory) {
  const identifiers = new Set();
  const addCandidate = (val) => {
    if (val === undefined || val === null) return;
    const str = String(val).trim();
    if (!str) return;
    identifiers.add(str);
    const ghsaMatches = str.match(/GHSA-[a-zA-Z0-9_-]+/gi);
    if (ghsaMatches) {
      for (const match of ghsaMatches) {
        identifiers.add(match.trim());
      }
    }
  };

  addCandidate(key);
  if (advisory && typeof advisory === 'object') {
    addCandidate(advisory.id);
    addCandidate(advisory.github_advisory_id);
    addCandidate(advisory.cve);
    addCandidate(advisory.url);

    const via = Array.isArray(advisory.via)
      ? advisory.via
      : advisory.via !== undefined && advisory.via !== null
        ? [advisory.via]
        : [];
    for (const item of via) {
      if (typeof item === 'string') {
        addCandidate(item);
      } else if (item && typeof item === 'object') {
        addCandidate(item.source);
        addCandidate(item.url);
        addCandidate(item.github_advisory_id);
        addCandidate(item.cve);
        addCandidate(item.name);
        addCandidate(item.id);
      }
    }
  }

  return [...identifiers];
}
