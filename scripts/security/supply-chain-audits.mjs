import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  defaultRepoRoot,
  PIP_MAX_ADVISORY_AGE_HOURS,
  emptyCounts,
  makeCounts,
  parseJson,
  isoTimestamp,
  normalizedFinding,
  advisoryTimestampFrom,
  freshnessRecord,
  normalisePipAudit,
  normaliseGitleaks,
} from './supply-chain-findings.mjs';
import {
  VERIFIED_BRACES_ADVISORY,
  advisoryEntries,
  loadIgnoredGhas,
  extractAdvisoryIdentifiers,
} from './dependency-advisories.mjs';

const PIP_AUDIT_VERSION = '2.7.3';
export function normalisePnpmAudit(raw, options = {}) {
  const parsed = parseJson(raw, 'pnpm audit');
  if (parsed.error) {
    return {
      valid: false,
      counts: emptyCounts(),
      findings: [],
      ignoredFindings: [],
      errors: [parsed.error],
      freshness: null,
    };
  }
  const data = parsed.value;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      valid: false,
      counts: emptyCounts(),
      findings: [],
      ignoredFindings: [],
      errors: ['[pnpm audit Parse Error] Expected an audit object'],
      freshness: null,
    };
  }

  const rawIgnored =
    options.ignoredGhas ||
    (options.rootDir
      ? loadIgnoredGhas(options.rootDir, options)
      : loadIgnoredGhas(defaultRepoRoot, options));
  const ignoredGhas =
    rawIgnored instanceof Set
      ? new Set([...rawIgnored].map((id) => String(id).trim().toUpperCase()))
      : new Set(Array.from(rawIgnored || []).map((id) => String(id).trim().toUpperCase()));
  if (ignoredGhas.has(VERIFIED_BRACES_ADVISORY)) {
    const policyIgnored = loadIgnoredGhas(options.rootDir || defaultRepoRoot, options);
    if (!policyIgnored.verifiedBracesPatch) ignoredGhas.delete(VERIFIED_BRACES_ADVISORY);
  }

  const findings = [];
  const ignoredFindings = [];
  for (const { key, advisory } of advisoryEntries(data)) {
    if (!advisory || typeof advisory !== 'object') continue;
    const via = Array.isArray(advisory.via) ? advisory.via : [];
    const viaObject = via.find((item) => item && typeof item === 'object') || {};
    const candidateIds = extractAdvisoryIdentifiers(key, advisory);
    const matchedIgnoredGhsa = candidateIds.find((candidate) =>
      ignoredGhas.has(candidate.toUpperCase()),
    );
    const ghsaId = candidateIds.find((candidate) => /^GHSA-[a-zA-Z0-9_-]+$/i.test(candidate));
    const packageName = advisory.module_name || advisory.package || advisory.name || key;
    const message =
      advisory.title ||
      advisory.overview ||
      viaObject.title ||
      `Known vulnerability in ${packageName || 'Node dependency'}`;

    if (matchedIgnoredGhsa) {
      ignoredFindings.push({
        ...normalizedFinding({
          scanner: 'pnpm-audit',
          id:
            matchedIgnoredGhsa ||
            ghsaId ||
            advisory.cve ||
            advisory.id ||
            viaObject.source ||
            key ||
            'pnpm-audit:advisory',
          severity: advisory.severity || viaObject.severity || 'Medium',
          file: 'package.json',
          line: 1,
          message: `${packageName || 'Node dependency'}: ${message}`,
        }),
        ignoredReason: `Matched ignored GHSA advisory ${matchedIgnoredGhsa}`,
      });
    } else {
      const id =
        ghsaId || advisory.cve || advisory.id || viaObject.source || key || 'pnpm-audit:advisory';
      findings.push(
        normalizedFinding({
          scanner: 'pnpm-audit',
          id,
          severity: advisory.severity || viaObject.severity || 'Medium',
          file: 'package.json',
          line: 1,
          message: `${packageName || 'Node dependency'}: ${message}`,
        }),
      );
    }
  }

  const hasExplicitAdvisories =
    (data && typeof data.advisories === 'object' && data.advisories !== null) ||
    (data && typeof data.vulnerabilities === 'object' && data.vulnerabilities !== null);
  const metadataCounts = data.metadata?.vulnerabilities;
  if (!hasExplicitAdvisories && metadataCounts && typeof metadataCounts === 'object') {
    const targets = [
      ['critical', 'Critical'],
      ['high', 'High'],
      ['moderate', 'Medium'],
      ['medium', 'Medium'],
      ['low', 'Low'],
      ['info', 'Informational'],
      ['informational', 'Informational'],
    ];
    const represented = makeCounts(findings);
    for (const [sourceKey, severity] of targets) {
      const total = Number(metadataCounts[sourceKey]);
      if (!Number.isInteger(total) || total <= represented[severity]) continue;
      for (let index = represented[severity]; index < total; index += 1) {
        findings.push(
          normalizedFinding({
            scanner: 'pnpm-audit',
            id: `pnpm-audit:${severity.toLowerCase()}:${index + 1}`,
            severity,
            file: 'package.json',
            line: 1,
            message: `${severity} advisory reported by npm registry`,
          }),
        );
      }
      represented[severity] = total;
    }
  }

  const advisoryDatabaseTimestamp =
    advisoryTimestampFrom(data) || isoTimestamp(options.advisoryDatabaseTimestamp);
  const freshness = freshnessRecord({
    source: 'npm advisory registry via pnpm audit',
    mode: data?.freshness?.mode || 'live',
    checkedAt: options.checkedAt,
    maxAdvisoryAgeHours: PIP_MAX_ADVISORY_AGE_HOURS,
    advisoryDatabaseTimestamp,
    advisoryQueriedAt: options.advisoryQueriedAt,
    advisoryTimestampKind: options.advisoryTimestampKind,
    advisoryTimestampEvidence: options.advisoryTimestampEvidence,
    usedOfflineCache: data?.freshness?.usedOfflineCache,
  });
  return {
    valid: true,
    counts: makeCounts(findings),
    findings,
    ignoredFindings,
    errors: [],
    freshness,
  };
}

function commandResult(execFn, command, args, rootDir) {
  try {
    const isCmd =
      process.platform === 'win32' &&
      (command === 'pnpm' || command.endsWith('.cmd') || command.endsWith('.bat'));
    const result = execFn(command, args, {
      cwd: rootDir,
      encoding: 'utf8',
      shell: isCmd,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!result || typeof result !== 'object') {
      return { status: null, stdout: '', stderr: '', error: new Error('invalid scanner result') };
    }
    return {
      status: Number.isInteger(result.status) ? result.status : null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      error: result.error || null,
    };
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error };
  }
}

function executionError(label, result) {
  if (result.error?.code === 'ENOENT')
    return `[${label} Execution Error] Scanner executable unavailable`;
  if (result.error?.code === 'ETIMEDOUT')
    return `[${label} Execution Error] Scanner execution timed out`;
  if (result.error) return `[${label} Execution Error] Scanner execution failed`;
  if (result.status === null || result.status === undefined)
    return `[${label} Execution Error] Scanner did not return an exit status`;
  return `[${label} Execution Error] Scanner exited without parseable evidence (status ${result.status})`;
}

function readReportFile(path) {
  if (!path || !existsSync(path)) return '';
  try {
    const content = readFileSync(path, 'utf8');
    unlinkSync(path);
    return content;
  } catch {
    return '';
  }
}

export function prepareRawReportDir(rootDir, requested) {
  if (requested) {
    const dir = isAbsolute(requested) ? requested : resolve(rootDir, requested);
    mkdirSync(dir, { recursive: true });
    return { dir, cleanup: false };
  }
  const dir = mkdtempSync(join(tmpdir(), 'flight-booking-supply-chain-'));
  return { dir, cleanup: true };
}

export function runPipAudit(options = {}) {
  const rootDir = resolve(options.rootDir || defaultRepoRoot);
  const execFn = options.execFn || spawnSync;
  const checkedAt = options.checkedAt || new Date().toISOString();
  const rawReportDir =
    options.rawReportDir || mkdtempSync(join(tmpdir(), 'flight-booking-pip-audit-'));
  const ownsReportDir = !options.rawReportDir;
  mkdirSync(rawReportDir, { recursive: true });
  const requirementsPath = join(rawReportDir, 'agent-requirements.txt');
  const reportPath = join(rawReportDir, 'pip-audit.json');
  const cacheDir = mkdtempSync(join(rawReportDir, 'pip-audit-cache-'));
  const errors = [];
  let parsed = null;

  try {
    const exportResult = commandResult(
      execFn,
      'uv',
      [
        'export',
        '--package',
        'agent',
        '--locked',
        '--no-dev',
        '--format',
        'requirements-txt',
        '--output-file',
        requirementsPath,
      ],
      rootDir,
    );
    if (exportResult.error || exportResult.status !== 0) {
      errors.push(executionError('pip-audit lock export', exportResult));
    } else {
      if (!existsSync(requirementsPath) && exportResult.stdout) {
        writeFileSync(requirementsPath, exportResult.stdout, 'utf8');
      }
      const auditResult = commandResult(
        execFn,
        'uv',
        [
          'tool',
          'run',
          `--from`,
          `pip-audit==${PIP_AUDIT_VERSION}`,
          'pip-audit',
          '--requirement',
          requirementsPath,
          '--format',
          'json',
          '--output',
          reportPath,
          '--cache-dir',
          cacheDir,
        ],
        rootDir,
      );
      const raw = readReportFile(reportPath) || auditResult.stdout;
      parsed = normalisePipAudit(raw, {
        checkedAt,
        advisoryDatabaseTimestamp: options.advisoryDatabaseTimestamp || null,
        advisoryQueriedAt:
          raw.trim() && (auditResult.status === 0 || auditResult.status === 1) ? checkedAt : null,
        advisoryTimestampKind: options.advisoryDatabaseTimestamp ? 'database' : 'queried-at',
        advisoryTimestampEvidence: options.advisoryDatabaseTimestamp
          ? 'scanner-provided advisory database timestamp'
          : 'live registry query observed at checkedAt',
      });
      if (!parsed.valid) errors.push(...parsed.errors);
      if (auditResult.error || (auditResult.status !== 0 && auditResult.status !== 1)) {
        errors.push(executionError('pip-audit', auditResult));
      }
      if ((auditResult.status === 0 || auditResult.status === 1) && !raw.trim()) {
        errors.push('[pip-audit Error] Scanner returned no report evidence');
      }
    }
  } catch {
    errors.push('[pip-audit Execution Error] Scanner execution failed');
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
    if (ownsReportDir) rmSync(rawReportDir, { recursive: true, force: true });
  }

  return {
    timestamp: checkedAt,
    advisoryDatabaseTimestamp: parsed?.freshness?.advisoryDatabaseTimestamp || null,
    freshness:
      parsed?.freshness ||
      freshnessRecord({
        source: 'PyPI advisory database via pip-audit',
        mode: 'live',
        checkedAt,
        maxAdvisoryAgeHours: PIP_MAX_ADVISORY_AGE_HOURS,
        advisoryDatabaseTimestamp: null,
        advisoryQueriedAt: null,
        advisoryTimestampKind: 'unknown',
        advisoryTimestampEvidence: 'no successful scanner evidence',
        usedOfflineCache: false,
      }),
    counts: parsed?.counts || emptyCounts(),
    findings: parsed?.findings || [],
    errors,
  };
}

export function runPnpmAudit(options = {}) {
  const rootDir = resolve(options.rootDir || defaultRepoRoot);
  const execFn = options.execFn || spawnSync;
  const checkedAt = options.checkedAt || new Date().toISOString();
  const result = commandResult(
    execFn,
    'pnpm',
    ['audit', '--audit-level', 'moderate', '--json'],
    rootDir,
  );
  const ignoredGhas = options.ignoredGhas || loadIgnoredGhas(rootDir, options);
  const parsed = normalisePnpmAudit(result.stdout, {
    ...options,
    rootDir,
    ignoredGhas,
    checkedAt,
    advisoryDatabaseTimestamp: options.advisoryDatabaseTimestamp || null,
    advisoryQueriedAt:
      result.stdout.trim() && (result.status === 0 || result.status === 1) ? checkedAt : null,
    advisoryTimestampKind: options.advisoryDatabaseTimestamp ? 'database' : 'queried-at',
    advisoryTimestampEvidence: options.advisoryDatabaseTimestamp
      ? 'scanner-provided advisory database timestamp'
      : 'live registry query observed at checkedAt',
  });
  const errors = parsed.errors ? [...parsed.errors] : [];
  if (result.error || (result.status !== 0 && result.status !== 1))
    errors.push(executionError('pnpm audit', result));
  if ((result.status === 0 || result.status === 1) && !result.stdout.trim()) {
    errors.push('[pnpm audit Error] Scanner returned no report evidence');
  }
  return {
    timestamp: checkedAt,
    advisoryDatabaseTimestamp: parsed.freshness?.advisoryDatabaseTimestamp || null,
    freshness:
      parsed.freshness ||
      freshnessRecord({
        source: 'npm advisory registry via pnpm audit',
        mode: 'live',
        checkedAt,
        advisoryDatabaseTimestamp: null,
        advisoryQueriedAt: null,
        advisoryTimestampKind: 'unknown',
        advisoryTimestampEvidence: 'no successful scanner evidence',
        usedOfflineCache: false,
      }),
    counts: parsed.counts,
    findings: parsed.findings,
    ignoredFindings: parsed.ignoredFindings || [],
    errors,
  };
}

export function runSecretScan(options = {}) {
  const rootDir = resolve(options.rootDir || defaultRepoRoot);
  const execFn = options.execFn || spawnSync;
  const checkedAt = options.checkedAt || new Date().toISOString();
  const rawReportDir =
    options.rawReportDir || mkdtempSync(join(tmpdir(), 'flight-booking-gitleaks-'));
  const ownsReportDir = !options.rawReportDir;
  mkdirSync(rawReportDir, { recursive: true });
  const errors = [];
  const findings = [];
  const configFile = join(rootDir, '.gitleaks.toml');
  const configArgs = existsSync(configFile) ? ['--config', configFile] : [];
  const scanDefinitions = [
    {
      label: 'gitleaks history',
      reportPath: join(rawReportDir, 'gitleaks-history.json'),
      args: [
        'detect',
        '--source',
        rootDir,
        ...configArgs,
        '--verbose',
        '--report-format',
        'json',
        '--report-path',
        join(rawReportDir, 'gitleaks-history.json'),
        '--redact',
        '--log-opts=--all',
      ],
      mode: 'history',
    },
    {
      label: 'gitleaks working tree',
      reportPath: join(rawReportDir, 'gitleaks-working-tree.json'),
      args: [
        'detect',
        '--source',
        rootDir,
        ...configArgs,
        '--verbose',
        '--report-format',
        'json',
        '--report-path',
        join(rawReportDir, 'gitleaks-working-tree.json'),
        '--redact',
        '--no-git',
      ],
      mode: 'working-tree',
    },
  ];

  try {
    for (const definition of scanDefinitions) {
      const result = commandResult(execFn, 'gitleaks', definition.args, rootDir);
      // Gitleaks writes a JSON file, while logs remain on stdout/stderr. Read,
      // normalize, and delete the redacted intermediate immediately.
      const reportContent = readReportFile(definition.reportPath);
      const cleanReport = reportContent && reportContent.trim() !== 'null' ? reportContent : '';
      const hasJsonStdout = Boolean(
        result.stdout &&
        (result.stdout.trim().startsWith('[') || result.stdout.trim().startsWith('{')),
      );
      const raw = cleanReport || (result.status === 0 && !hasJsonStdout ? '[]' : result.stdout);
      const parsed = normaliseGitleaks(raw, { checkedAt, mode: definition.mode });
      const hasEvidence = parsed.valid && (raw.trim() !== '' || result.status === 0);
      if (!hasEvidence) {
        if (parsed.errors.length > 0) errors.push(...parsed.errors);
        else errors.push(`[${definition.label} Error] Scanner returned no report evidence`);
      }
      if (result.error || (result.status !== 0 && result.status !== 1))
        errors.push(executionError(definition.label, result));
      findings.push(...parsed.findings);
    }
  } finally {
    if (ownsReportDir) rmSync(rawReportDir, { recursive: true, force: true });
  }

  const dedupedFindings = [
    ...new Map(findings.map((finding) => [finding.fingerprint, finding])).values(),
  ];
  return {
    timestamp: checkedAt,
    freshness: freshnessRecord({
      source: 'Gitleaks static detection rules',
      mode: 'history-and-working-tree',
      checkedAt,
      usedOfflineCache: false,
    }),
    counts: makeCounts(dedupedFindings),
    findings: dedupedFindings,
    errors,
  };
}
