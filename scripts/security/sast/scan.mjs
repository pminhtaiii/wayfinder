import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runAstFallbackScan } from './fallback.mjs';
import { evaluateFindings } from './policy.mjs';
import { DEFAULT_STANDARD_RULESETS } from './rules.mjs';
import { parseSarifResults, writeFallbackSarif } from './sarif.mjs';
import {
  calculateFileCensus,
  defaultRepoRoot,
  DEFAULT_WORKSPACES,
  resolveTargetFiles,
} from './targets.mjs';

/**
 * High-level SAST scan runner coordinating census, file resolution, Semgrep execution, and evaluation.
 */
export function runSastScan(options = {}) {
  const rootDir = options.rootDir ? resolve(options.rootDir) : defaultRepoRoot;
  const execFn = options.execFn || spawnSync;
  const mode = options.mode || 'full';
  const configs = options.configs || [
    resolve(rootDir, 'tests/security/sast/guardrails.yml'),
    resolve(rootDir, 'tests/security/sast/ruleset.yml'),
    ...DEFAULT_STANDARD_RULESETS,
  ];
  const sarifOutput = options.sarifOutput ? resolve(rootDir, options.sarifOutput) : null;

  const defaultBaselinePath = resolve(rootDir, 'tests/security/sast/baseline.json');
  const defaultExceptionsPath = resolve(rootDir, 'tests/security/exceptions.json');

  const baseline =
    options.baseline !== undefined
      ? options.baseline
        ? resolve(rootDir, options.baseline)
        : null
      : existsSync(defaultBaselinePath)
        ? defaultBaselinePath
        : null;

  const exceptions =
    options.exceptions !== undefined
      ? options.exceptions
        ? resolve(rootDir, options.exceptions)
        : null
      : existsSync(defaultExceptionsPath)
        ? defaultExceptionsPath
        : null;

  const errors = [];

  // Step 1: Run source file census
  const census = calculateFileCensus({
    rootDir,
    workspaces: options.workspaces,
    minCounts: options.minCounts,
  });

  if (!census.passed) {
    errors.push(...census.errors);
    return {
      passed: false,
      exitCode: 1,
      census,
      targetFiles: [],
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  // Step 2: Resolve target files
  const targetResolution = resolveTargetFiles({
    rootDir,
    mode,
    workspaces: options.workspaces,
    diffBase: options.diffBase,
    gitDiffOutput: options.gitDiffOutput,
    execFn,
  });

  if (
    targetResolution.passed === false ||
    (targetResolution.errors && targetResolution.errors.length > 0)
  ) {
    errors.push(
      ...(targetResolution.errors || ['[Git Diff Error] Failed to resolve target files']),
    );
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  const targetFiles = targetResolution.files;

  // In diff mode with 0 files, pass immediately
  if (mode === 'diff' && targetFiles.length === 0) {
    return {
      passed: true,
      exitCode: 0,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors: [],
    };
  }

  // Step 3: Check baseline and exceptions paths if specified
  if (options.baseline && !existsSync(baseline)) {
    errors.push(`[Baseline Error] Baseline file does not exist: ${baseline}`);
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  if (options.exceptions && !existsSync(exceptions)) {
    errors.push(`[Exceptions Error] Exceptions file does not exist: ${exceptions}`);
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  // Step 4: Build Semgrep CLI execution arguments
  const semgrepArgs = ['--sarif'];
  if (sarifOutput) {
    mkdirSync(dirname(sarifOutput), { recursive: true });
    semgrepArgs.push('--output', sarifOutput);
  }
  const SNAPSHOT_DIR = resolve(rootDir, 'tests/security/sast/snapshots');
  for (const cfg of configs) {
    const isRegistry = typeof cfg === 'string' && (cfg.startsWith('p/') || cfg.startsWith('r/'));
    let resolvedConfig = cfg;
    if (isRegistry) {
      const hasExplicitVersion = cfg.includes('@');
      if (!hasExplicitVersion) {
        const sanitized = cfg.replace(/\//g, '-');
        const jsonSnapshot = resolve(SNAPSHOT_DIR, `${sanitized}.json`);
        const ymlSnapshot = resolve(SNAPSHOT_DIR, `${sanitized}.yml`);
        const yamlSnapshot = resolve(SNAPSHOT_DIR, `${sanitized}.yaml`);
        if (existsSync(jsonSnapshot)) {
          resolvedConfig = jsonSnapshot;
        } else if (existsSync(ymlSnapshot)) {
          resolvedConfig = ymlSnapshot;
        } else if (existsSync(yamlSnapshot)) {
          resolvedConfig = yamlSnapshot;
        }
      }
    } else {
      if (!existsSync(resolvedConfig)) {
        errors.push(`[SAST Config Error] Required config file does not exist: ${resolvedConfig}`);
        return {
          passed: false,
          exitCode: 1,
          census,
          targetResolution,
          findings: [],
          unbaselinedFindings: [],
          errors,
        };
      }
    }
    semgrepArgs.push('--config', resolvedConfig);
  }

  semgrepArgs.push('--metrics=off');

  semgrepArgs.push('--exclude', 'node_modules');
  semgrepArgs.push('--exclude', 'dist');
  semgrepArgs.push('--exclude', '.next');
  semgrepArgs.push('--exclude', '.venv');
  semgrepArgs.push('--exclude', '__pycache__');
  semgrepArgs.push('--exclude', '.pytest_cache');
  semgrepArgs.push('--exclude', 'fixtures');
  semgrepArgs.push('--exclude', 'tests/security/sast/fixtures');

  if (mode === 'diff') {
    semgrepArgs.push(...targetFiles);
  } else {
    const workspaces = options.workspaces || DEFAULT_WORKSPACES;
    semgrepArgs.push(...workspaces);
  }

  // Both engines use the same policy and verdict. Only fallback needs a synthesized report.
  function finishScan(findings, fallbackOutput) {
    const evalResult = evaluateFindings(findings, {
      baseline,
      exceptions,
      currentDate: options.currentDate,
    });

    if (!evalResult.passed) {
      errors.push(...evalResult.errors);
    }
    if (fallbackOutput) {
      try {
        writeFallbackSarif(fallbackOutput, findings);
      } catch (err) {
        errors.push(
          `[SAST Output Error] Failed to write SARIF output to ${fallbackOutput}: ${err.message}`,
        );
      }
    }

    const passed = evalResult.passed && errors.length === 0;
    const exitCode = passed ? 0 : 1;

    return {
      passed,
      exitCode,
      census,
      targetResolution,
      findings,
      unbaselinedFindings: evalResult.unbaselinedFindings || [],
      baselinedCount: evalResult.baselinedCount || 0,
      exceptedCount: evalResult.exceptedCount || 0,
      errors,
    };
  }

  const strictScanner = options.strictScanner || options.strict || false;
  const canUseFallback =
    !strictScanner &&
    (options.allowAstFallback || (process.platform === 'win32' && !options.execFn));

  let scanRes;
  try {
    scanRes = execFn('semgrep', semgrepArgs, {
      cwd: rootDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      maxBuffer: options.maxBuffer || 128 * 1024 * 1024,
    });
  } catch (err) {
    if (canUseFallback) {
      scanRes = null;
    } else {
      errors.push(
        `[SAST Execution Error] Semgrep CLI not found or failed to execute: ${err.message}`,
      );
      return {
        passed: false,
        exitCode: 1,
        census,
        targetResolution,
        findings: [],
        unbaselinedFindings: [],
        errors,
      };
    }
  }

  const scanStderr = (scanRes?.stderr || '').toLowerCase();
  const isMissingSemgrep =
    !scanRes ||
    scanRes.error ||
    scanStderr.includes('is not recognized') ||
    scanStderr.includes('command not found') ||
    scanStderr.includes('cannot find') ||
    scanStderr.includes('too long');

  if (isMissingSemgrep) {
    if (canUseFallback) {
      const fallbackResult = runAstFallbackScan(targetFiles, rootDir, { configs });
      const fallbackFindings = fallbackResult.findings || [];
      if (fallbackResult.errors && fallbackResult.errors.length > 0) {
        errors.push(...fallbackResult.errors);
      }
      return finishScan(fallbackFindings, sarifOutput);
    }

    const errMsg =
      scanRes?.error?.message || scanRes?.stderr?.trim() || 'Semgrep CLI not found in environment';
    errors.push(`[SAST Execution Error] Semgrep CLI not found or failed to execute: ${errMsg}`);
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  if (scanRes.status !== 0 && scanRes.status !== 1) {
    const diag = [
      scanRes.stderr ? `STDERR:\n${scanRes.stderr}` : '',
      scanRes.stdout ? `STDOUT:\n${scanRes.stdout}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    errors.push(
      `[SAST Crash] Semgrep crashed with exit status ${scanRes.status}:\n${diag || 'No output captured'}`,
    );
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  let sarifRaw = '';
  if (sarifOutput && existsSync(sarifOutput)) {
    try {
      sarifRaw = readFileSync(sarifOutput, 'utf8');
    } catch {
      sarifRaw = '';
    }
  }
  if (!sarifRaw.trim() && scanRes?.stdout) {
    sarifRaw = scanRes.stdout;
  }

  if (scanRes.status === 1 && sarifRaw.trim().length === 0) {
    errors.push(
      `[SAST Execution Error] Semgrep exited with status 1 without outputting results:\n${scanRes.stderr || 'No error output'}`,
    );
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  if (sarifOutput) {
    try {
      const sarifDir = dirname(sarifOutput);
      mkdirSync(sarifDir, { recursive: true });
      if (!existsSync(sarifOutput) || !readFileSync(sarifOutput, 'utf8').trim()) {
        writeFileSync(sarifOutput, sarifRaw, 'utf8');
      }
    } catch (err) {
      errors.push(
        `[SAST Output Error] Failed to write SARIF output to ${sarifOutput}: ${err.message}`,
      );
    }
  }

  let findings = [];
  try {
    findings = parseSarifResults(sarifRaw);
  } catch (err) {
    errors.push(`[SAST Parse Error] Failed to parse SARIF output: ${err.message}`);
    return {
      passed: false,
      exitCode: 1,
      census,
      targetResolution,
      findings: [],
      unbaselinedFindings: [],
      errors,
    };
  }

  return finishScan(findings);
}
