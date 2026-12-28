import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { scanPython } from './detectors.mjs';
import {
  computeFindingFingerprint,
  DEFAULT_STANDARD_RULESETS,
  SUPPORTED_STANDARD_RULESETS,
} from './rules.mjs';

/**
 * Deterministic Python and TSX AST/semantic rule scanner when Semgrep CLI is unavailable.
 */
export function runAstFallbackScan(targetFiles, rootDir, options = {}) {
  const findings = [];
  const errors = [];
  const configs = options.configs || DEFAULT_STANDARD_RULESETS;

  const enabledStandardPacks = new Set();
  for (const cfg of configs) {
    if (typeof cfg !== 'string') continue;
    if (cfg.startsWith('p/') || cfg.startsWith('r/')) {
      const basePack = cfg.split('@')[0];
      if (SUPPORTED_STANDARD_RULESETS.has(basePack)) {
        enabledStandardPacks.add(basePack);
      } else {
        errors.push(`[SAST Fallback Error] Unsupported standard ruleset: ${cfg}`);
      }
    } else {
      for (const standard of SUPPORTED_STANDARD_RULESETS) {
        const sanitized = standard.replace(/\//g, '-');
        if (
          cfg.endsWith(`${sanitized}.json`) ||
          cfg.endsWith(`${sanitized}.yml`) ||
          cfg.endsWith(`${sanitized}.yaml`)
        ) {
          enabledStandardPacks.add(standard);
          break;
        }
      }
    }
  }

  const hasSecrets = enabledStandardPacks.has('p/secrets');
  const hasOwasp = enabledStandardPacks.has('p/owasp-top-ten');
  const hasCustomRules =
    !options.configs ||
    configs.some(
      (cfg) =>
        typeof cfg === 'string' &&
        (cfg.includes('guardrails') || cfg.endsWith('.yml') || cfg.endsWith('.yaml')),
    );

  const pyFiles = targetFiles.filter((f) => f.endsWith('.py'));
  const jsTsFiles = targetFiles.filter(
    (f) =>
      f.endsWith('.ts') ||
      f.endsWith('.tsx') ||
      f.endsWith('.js') ||
      f.endsWith('.mjs') ||
      f.endsWith('.jsx'),
  );

  if (pyFiles.length > 0) {
    const python = scanPython(pyFiles, rootDir, enabledStandardPacks, hasCustomRules);
    for (const finding of python.findings) findings.push(finding);
    for (const error of python.errors) errors.push(error);
  }

  const SECRET_PATTERNS_JS = [
    {
      pattern: /-----BEGIN (?:[A-Z0-9_-]+ )?PRIVATE KEY-----/,
      msg: 'Hardcoded private key detected',
    },
    {
      pattern: /\b(?:AKIA|ABIA|ACCA|ASIA)[0-9A-Z]{16}\b/,
      msg: 'Hardcoded AWS access key detected',
    },
    {
      pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36}\b|\bgithub_pat_[0-9a-zA-Z_]{82}\b/,
      msg: 'Hardcoded GitHub token detected',
    },
    {
      pattern: /\bxox[baprs]-[0-9a-zA-Z-]{10,}\b/,
      msg: 'Hardcoded Slack token detected',
    },
    {
      pattern: /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{24,}\b/,
      msg: 'Hardcoded Stripe token detected',
    },
  ];

  const GENERIC_SECRET_ASSIGN_JS =
    /(?:const|let|var)\s+([A-Za-z0-9_$]*(?:api[_-]?key|secret[_-]?key|password|auth[_-]?token|access[_-]?token|private[_-]?key)[A-Za-z0-9_$]*)\s*=\s*['"]([A-Za-z0-9_\-+/=]{16,})['"]/i;

  for (const f of jsTsFiles) {
    const fullPath = resolve(rootDir, f);
    const norm = f.replaceAll('\\', '/');
    if (
      norm.includes('/tests/') ||
      norm.includes('/test/') ||
      norm.endsWith('.spec.tsx') ||
      norm.endsWith('.test.tsx') ||
      norm.endsWith('.spec.ts') ||
      norm.endsWith('.test.ts') ||
      norm.endsWith('.spec.js') ||
      norm.endsWith('.test.js') ||
      norm.endsWith('.spec.mjs') ||
      norm.endsWith('.test.mjs')
    ) {
      continue;
    }

    if (!existsSync(fullPath)) {
      if (f.endsWith('.tsx') || f.endsWith('.jsx')) {
        errors.push(`[AST Fallback Error] TSX file does not exist: ${f}`);
      } else {
        errors.push(`[AST Fallback Error] File does not exist: ${f}`);
      }
      continue;
    }

    try {
      const content = readFileSync(fullPath, 'utf8');

      let scriptKind = ts.ScriptKind.JS;
      if (norm.endsWith('.tsx')) {
        scriptKind = ts.ScriptKind.TSX;
      } else if (norm.endsWith('.jsx')) {
        scriptKind = ts.ScriptKind.JSX;
      } else if (norm.endsWith('.ts')) {
        scriptKind = ts.ScriptKind.TS;
      }

      const sf = ts.createSourceFile(norm, content, ts.ScriptTarget.Latest, true, scriptKind);
      const parseDiags = sf.parseDiagnostics || [];
      if (parseDiags.length > 0) {
        for (const diag of parseDiags) {
          const diagMsg =
            typeof diag.messageText === 'string'
              ? diag.messageText
              : diag.messageText?.messageText || 'Syntax error';
          const line =
            diag.start !== undefined && sf.getLineAndCharacterOfPosition
              ? sf.getLineAndCharacterOfPosition(diag.start).line + 1
              : 1;
          errors.push(`[AST Fallback Error] Syntax error in ${norm} (line ${line}): ${diagMsg}`);
        }
        continue;
      }

      const lines = content.split('\n');
      const fileImportsChildProcess =
        content.includes('child_process') &&
        /(?:import\s*\{[^}]*\bexec\b[^}]*\}\s*from|require\(['"](?:node:)?child_process['"]\))/.test(
          content,
        );

      for (let l = 0; l < lines.length; l++) {
        const line = lines[l];
        const lineNum = l + 1;
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
          continue;
        }

        // 1. dangerouslySetInnerHTML
        if (line.includes('dangerouslySetInnerHTML')) {
          if (hasCustomRules) {
            const msg = 'Unsafe HTML interpolation via dangerouslySetInnerHTML';
            const fp = computeFindingFingerprint('safe-html-interpolation', norm, lineNum, msg);
            findings.push({
              ruleId: 'safe-html-interpolation',
              level: 'error',
              severity: 'ERROR',
              file: norm,
              startLine: lineNum,
              endLine: lineNum,
              message: msg,
              fingerprint: fp,
            });
          }

          if (hasOwasp) {
            const owaspMsg = 'Unsafe HTML interpolation via dangerouslySetInnerHTML';
            const owaspFp = computeFindingFingerprint(
              'p/owasp-top-ten:xss',
              norm,
              lineNum,
              owaspMsg,
            );
            findings.push({
              ruleId: 'p/owasp-top-ten:xss',
              level: 'error',
              severity: 'ERROR',
              file: norm,
              startLine: lineNum,
              endLine: lineNum,
              message: owaspMsg,
              fingerprint: owaspFp,
            });
          }
        }

        // 2. eval(...) and new Function(...)
        if (hasOwasp) {
          if (/\beval\s*\(/.test(line) || /\bnew\s+Function\s*\(/.test(line)) {
            const msg = 'Code injection via eval() or new Function()';
            const fp = computeFindingFingerprint(
              'p/owasp-top-ten:code-injection',
              norm,
              lineNum,
              msg,
            );
            findings.push({
              ruleId: 'p/owasp-top-ten:code-injection',
              level: 'error',
              severity: 'ERROR',
              file: norm,
              startLine: lineNum,
              endLine: lineNum,
              message: msg,
              fingerprint: fp,
            });
          }

          // 3. child_process.exec(...)
          if (
            /(?:child_process|childProcess|cp)\.exec\s*\(/.test(line) ||
            (fileImportsChildProcess && /\bexec\s*\(/.test(line) && !line.includes('.exec('))
          ) {
            const msg = 'Command injection via child_process.exec';
            const fp = computeFindingFingerprint(
              'p/owasp-top-ten:command-injection',
              norm,
              lineNum,
              msg,
            );
            findings.push({
              ruleId: 'p/owasp-top-ten:command-injection',
              level: 'error',
              severity: 'ERROR',
              file: norm,
              startLine: lineNum,
              endLine: lineNum,
              message: msg,
              fingerprint: fp,
            });
          }
        }

        // 4. Hardcoded secrets in JS/TS
        if (hasSecrets) {
          let secretFound = false;
          for (const sp of SECRET_PATTERNS_JS) {
            if (sp.pattern.test(line)) {
              secretFound = true;
              const fp = computeFindingFingerprint(
                'p/secrets:hardcoded-secret',
                norm,
                lineNum,
                sp.msg,
              );
              findings.push({
                ruleId: 'p/secrets:hardcoded-secret',
                level: 'error',
                severity: 'ERROR',
                file: norm,
                startLine: lineNum,
                endLine: lineNum,
                message: sp.msg,
                fingerprint: fp,
              });
              break;
            }
          }

          if (!secretFound) {
            const assignMatch = GENERIC_SECRET_ASSIGN_JS.exec(line);
            if (assignMatch) {
              const varName = assignMatch[1];
              const varVal = assignMatch[2].toLowerCase();
              if (
                ![
                  'test',
                  'dummy',
                  'mock',
                  'example',
                  'change',
                  'placeholder',
                  'none',
                  'todo',
                  'your_',
                ].some((p) => varVal.includes(p))
              ) {
                const msg = `Hardcoded secret detected in assignment to ${varName}`;
                const fp = computeFindingFingerprint(
                  'p/secrets:hardcoded-secret',
                  norm,
                  lineNum,
                  msg,
                );
                findings.push({
                  ruleId: 'p/secrets:hardcoded-secret',
                  level: 'error',
                  severity: 'ERROR',
                  file: norm,
                  startLine: lineNum,
                  endLine: lineNum,
                  message: msg,
                  fingerprint: fp,
                });
              }
            }
          }
        }
      }
    } catch (err) {
      if (f.endsWith('.tsx') || f.endsWith('.jsx')) {
        errors.push(`[AST Fallback Error] Failed to read TSX file ${f}: ${err.message}`);
      } else {
        errors.push(`[AST Fallback Error] Failed to read file ${f}: ${err.message}`);
      }
    }
  }

  return { findings, errors };
}
