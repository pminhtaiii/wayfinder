import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { computeFindingFingerprint } from './rules.mjs';

export function scanPython(pyFiles, rootDir, enabledStandardPacks, hasCustomRules) {
  const findings = [];
  const errors = [];
  const pythonScript = `
import ast, sys, json, os, re

raw_input = json.loads(sys.stdin.read())
if isinstance(raw_input, dict):
    files = raw_input.get('files', [])
    packs = set(raw_input.get('packs', []))
    has_custom = bool(raw_input.get('hasCustomRules', True))
else:
    files = raw_input
    packs = {'p/default', 'p/owasp-top-ten', 'p/security-audit', 'p/secrets'}
    has_custom = True

findings = []
errors = []

has_secrets = 'p/secrets' in packs
has_owasp = 'p/owasp-top-ten' in packs
has_security_audit = 'p/security-audit' in packs
has_default = 'p/default' in packs

tool_names = {
    'ToolNode', 'search_flights', 'booking_detail', 'booking_summaries',
    'get_preferences', 'check_booking_readiness', 'signal_checkout_intent', 'tool_function'
}
sensitive_tokens = {'prompt', 'user_input', 'raw_message', 'raw_payload', 'unredacted_output'}

SECRET_PATTERNS = [
    (re.compile(r'-----BEGIN (?:[A-Z0-9_-]+ )?PRIVATE KEY-----'), 'Hardcoded private key detected'),
    (re.compile(r'\\b(?:AKIA|ABIA|ACCA|ASIA)[0-9A-Z]{16}\\b'), 'Hardcoded AWS access key detected'),
    (re.compile(r'\\b(?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36}\\b|\\bgithub_pat_[0-9a-zA-Z_]{82}\\b'), 'Hardcoded GitHub token detected'),
    (re.compile(r'\\bxox[baprs]-[0-9a-zA-Z-]{10,}\\b'), 'Hardcoded Slack token detected'),
    (re.compile(r'\\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{24,}\\b'), 'Hardcoded Stripe token detected'),
]

for rel_path, full_path in files:
    norm_rel = rel_path.replace('\\\\', '/')
    is_test = (
        '/tests/' in norm_rel or
        '/test/' in norm_rel or
        os.path.basename(norm_rel).startswith('test_') or
        norm_rel.endswith('.spec.ts') or
        norm_rel.endswith('.test.ts')
    )
    if is_test:
        continue

    if not os.path.exists(full_path):
        errors.append(f"File not found: {norm_rel}")
        continue

    try:
        with open(full_path, 'rb') as f:
            raw_bytes = f.read()
            tree = ast.parse(raw_bytes)
    except Exception as e:
        errors.append(f"AST parse error in {norm_rel}: {str(e)}")
        continue

    is_guardrails = 'guardrails' in norm_rel
    is_agent = 'agent' in norm_rel
    secret_lines = set()

    if has_secrets:
        try:
            content_lines = raw_bytes.decode('utf-8', errors='replace').splitlines()
            for line_idx, line in enumerate(content_lines, start=1):
                trimmed = line.strip()
                if trimmed.startswith('#'):
                    continue
                for pat, msg in SECRET_PATTERNS:
                    if pat.search(line):
                        secret_lines.add(line_idx)
                        findings.append({
                            'ruleId': 'p/secrets:hardcoded-secret',
                            'file': norm_rel,
                            'line': line_idx,
                            'message': msg,
                            'severity': 'ERROR',
                            'level': 'error'
                        })
                        break
        except Exception:
            pass

    class Visitor(ast.NodeVisitor):
        def visit_Import(self, node):
            if has_default:
                for alias in node.names:
                    if alias.name in ('marshal', 'shelve'):
                        findings.append({
                            'ruleId': 'p/default:dangerous-module',
                            'file': norm_rel,
                            'line': node.lineno,
                            'message': f'Dangerous module imported: {alias.name}',
                            'severity': 'ERROR',
                            'level': 'error'
                        })
            self.generic_visit(node)

        def visit_ImportFrom(self, node):
            if has_default:
                if node.module in ('marshal', 'shelve'):
                    findings.append({
                        'ruleId': 'p/default:dangerous-module',
                        'file': norm_rel,
                        'line': node.lineno,
                        'message': f'Dangerous module imported: {node.module}',
                        'severity': 'ERROR',
                        'level': 'error'
                    })
            self.generic_visit(node)

        def visit_Assign(self, node):
            if has_secrets and node.lineno not in secret_lines:
                for target in node.targets:
                    target_name = ''
                    if isinstance(target, ast.Name):
                        target_name = target.id
                    elif isinstance(target, ast.Attribute):
                        target_name = target.attr
                    if target_name:
                        lower_name = target_name.lower()
                        is_sec = (
                            any(k in lower_name for k in ('api_key', 'secret_key', 'private_key', 'auth_token', 'access_token', 'password', 'client_secret')) or
                            lower_name in ('secret', 'token', 'api_key')
                        )
                        if is_sec:
                            val_str = None
                            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                                val_str = node.value.value
                            if val_str:
                                val_t = val_str.strip()
                                if len(val_t) >= 16 and not any(p in val_t.lower() for p in ('test', 'dummy', 'mock', 'example', 'change', 'placeholder', 'none', 'todo', 'your_')):
                                    secret_lines.add(node.lineno)
                                    findings.append({
                                        'ruleId': 'p/secrets:hardcoded-secret',
                                        'file': norm_rel,
                                        'line': node.lineno,
                                        'message': f'Hardcoded secret detected in assignment to {target_name}',
                                        'severity': 'ERROR',
                                        'level': 'error'
                                    })
                                    break
            self.generic_visit(node)

        def visit_Call(self, node):
            func = node.func
            if has_custom and is_guardrails:
                if isinstance(func, ast.Name) and func.id in ('ChatOpenAI', 'ChatAnthropic', 'ChatGoogleGenerativeAI', 'OpenAI'):
                    findings.append({'ruleId': 'no-llm-in-guardrails', 'file': norm_rel, 'line': node.lineno, 'message': 'LLM model initialization inside guardrails', 'severity': 'ERROR', 'level': 'error'})
                elif isinstance(func, ast.Attribute) and func.attr in ('invoke', 'ainvoke'):
                    findings.append({'ruleId': 'no-llm-in-guardrails', 'file': norm_rel, 'line': node.lineno, 'message': 'LLM invoke call inside guardrails', 'severity': 'ERROR', 'level': 'error'})

                if isinstance(func, ast.Name) and func.id in ('eval', 'exec', '__import__'):
                    findings.append({'ruleId': 'no-dynamic-imports-in-guardrails', 'file': norm_rel, 'line': node.lineno, 'message': 'Dynamic code execution/import in guardrails', 'severity': 'ERROR', 'level': 'error'})
                elif isinstance(func, ast.Attribute) and func.attr == 'import_module':
                    if isinstance(func.value, ast.Name) and func.value.id == 'importlib':
                        findings.append({'ruleId': 'no-dynamic-imports-in-guardrails', 'file': norm_rel, 'line': node.lineno, 'message': 'Dynamic importlib call in guardrails', 'severity': 'ERROR', 'level': 'error'})

            if has_custom and (is_guardrails or is_agent):
                if isinstance(func, ast.Name) and func.id in tool_names:
                    findings.append({'ruleId': 'no-unshielded-tool-execution', 'file': norm_rel, 'line': node.lineno, 'message': 'Direct unshielded tool invocation', 'severity': 'ERROR', 'level': 'error'})

            # Standard Rules: eval/exec
            is_eval_exec = False
            if isinstance(func, ast.Name) and func.id in ('eval', 'exec'):
                is_eval_exec = True
            elif isinstance(func, ast.Attribute) and func.attr in ('eval', 'exec'):
                if isinstance(func.value, ast.Name) and func.value.id in ('builtins', '__builtins__'):
                    is_eval_exec = True

            if is_eval_exec:
                if has_owasp:
                    findings.append({'ruleId': 'p/owasp-top-ten:eval-injection', 'file': norm_rel, 'line': node.lineno, 'message': 'Code injection via eval or exec', 'severity': 'ERROR', 'level': 'error'})
                if has_default:
                    findings.append({'ruleId': 'no-generic-eval-exec', 'file': norm_rel, 'line': node.lineno, 'message': 'Dynamic code execution via eval/exec', 'severity': 'ERROR', 'level': 'error'})

            # Standard Rules: Command Injection (os.system, os.popen, subprocess with shell=True)
            if has_owasp:
                is_cmd = False
                if isinstance(func, ast.Attribute) and func.attr in ('system', 'popen'):
                    if isinstance(func.value, ast.Name) and func.value.id == 'os':
                        is_cmd = True
                elif ((isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == 'subprocess') or
                      (isinstance(func, ast.Name) and func.id in ('run', 'Popen', 'call', 'check_output', 'check_call'))):
                    for kw in node.keywords:
                        if kw.arg == 'shell':
                            if isinstance(kw.value, ast.Constant) and bool(kw.value.value):
                                is_cmd = True
                            elif hasattr(ast, 'NameConstant') and isinstance(kw.value, ast.NameConstant) and bool(kw.value.value):
                                is_cmd = True
                if is_cmd:
                    findings.append({'ruleId': 'p/owasp-top-ten:command-injection', 'file': norm_rel, 'line': node.lineno, 'message': 'Command injection via os.system or subprocess with shell=True', 'severity': 'ERROR', 'level': 'error'})

            # Standard Rules: Insecure Deserialization & weak crypto (p/security-audit)
            if has_security_audit:
                if isinstance(func, ast.Attribute) and func.attr in ('loads', 'load', 'Unpickler'):
                    if isinstance(func.value, ast.Name) and func.value.id in ('pickle', '_pickle'):
                        findings.append({'ruleId': 'p/security-audit:insecure-deserialization', 'file': norm_rel, 'line': node.lineno, 'message': 'Insecure deserialization via pickle', 'severity': 'ERROR', 'level': 'error'})

                if isinstance(func, ast.Attribute) and func.attr == 'load':
                    if isinstance(func.value, ast.Name) and func.value.id == 'yaml':
                        loader_kw = next((kw for kw in node.keywords if kw.arg == 'Loader'), None)
                        safe = False
                        if loader_kw:
                            val_str = ast.unparse(loader_kw.value) if hasattr(ast, 'unparse') else str(loader_kw.value)
                            if 'SafeLoader' in val_str or 'CSafeLoader' in val_str:
                                safe = True
                        if not safe:
                            findings.append({'ruleId': 'p/security-audit:insecure-yaml-load', 'file': norm_rel, 'line': node.lineno, 'message': 'Insecure yaml.load without SafeLoader', 'severity': 'ERROR', 'level': 'error'})

                is_weak_hash = False
                if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == 'hashlib':
                    if func.attr in ('md5', 'sha1'):
                        is_weak_hash = True
                    elif func.attr == 'new' and node.args:
                        first_arg = node.args[0]
                        if isinstance(first_arg, ast.Constant) and str(first_arg.value).lower() in ('md5', 'sha1'):
                            is_weak_hash = True
                if is_weak_hash:
                    findings.append({'ruleId': 'p/security-audit:weak-crypto-hash', 'file': norm_rel, 'line': node.lineno, 'message': 'Use of weak cryptographic hash (MD5/SHA1)', 'severity': 'WARNING', 'level': 'warning'})

            # Standard Rules: SQL Injection via formatted query string
            if has_owasp:
                if isinstance(func, ast.Attribute) and func.attr in ('execute', 'raw', '$queryRawUnsafe'):
                    if node.args:
                        first_arg = node.args[0]
                        is_sqli = False
                        if isinstance(first_arg, ast.JoinedStr):
                            arg_text = ast.unparse(first_arg).upper() if hasattr(ast, 'unparse') else ''
                            if any(w in arg_text for w in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'FROM', 'WHERE')):
                                is_sqli = True
                        elif isinstance(first_arg, ast.BinOp) and isinstance(first_arg.op, ast.Mod):
                            arg_text = ast.unparse(first_arg.left).upper() if hasattr(ast, 'unparse') else ''
                            if any(w in arg_text for w in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'FROM', 'WHERE')):
                                is_sqli = True
                        if is_sqli:
                            findings.append({'ruleId': 'p/owasp-top-ten:sql-injection', 'file': norm_rel, 'line': node.lineno, 'message': 'SQL injection via dynamically formatted query string', 'severity': 'ERROR', 'level': 'error'})

            is_log = False
            if isinstance(func, ast.Attribute) and func.attr in ('debug', 'info', 'warning', 'error', 'critical', 'exception'):
                if ((isinstance(func.value, ast.Name) and ('logger' in func.value.id.lower() or func.value.id == 'logging')) or
                    (isinstance(func.value, ast.Attribute) and 'logger' in func.value.attr.lower())):
                    is_log = True
            if has_custom and is_log:
                found = False
                for arg in node.args:
                    arg_str = ast.unparse(arg).lower() if hasattr(ast, 'unparse') else str(arg)
                    if any(t in arg_str for t in sensitive_tokens):
                        found = True; break
                if not found:
                    for kw in node.keywords:
                        kw_str = ast.unparse(kw.value).lower() if hasattr(ast, 'unparse') else str(kw.value)
                        if any(t in kw_str for t in sensitive_tokens):
                            found = True; break
                if found:
                    findings.append({'ruleId': 'no-raw-payload-logging', 'file': norm_rel, 'line': node.lineno, 'message': 'Raw payload logging detected', 'severity': 'ERROR', 'level': 'error'})
            self.generic_visit(node)

    Visitor().visit(tree)

print(json.dumps({'findings': findings, 'errors': errors}))
`;
  try {
    const inputPayload = JSON.stringify({
      files: pyFiles.map((f) => [f, resolve(rootDir, f)]),
      packs: Array.from(enabledStandardPacks),
      hasCustomRules,
    });
    const res = spawnSync('python', ['-c', pythonScript], {
      input: inputPayload,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (res.error) {
      errors.push(`[AST Fallback Error] Python process failed to spawn: ${res.error.message}`);
    } else if (res.status !== 0) {
      errors.push(
        `[AST Fallback Error] Python process exited with status ${res.status}: ${res.stderr || res.stdout || 'Unknown error'}`,
      );
    } else if (res.stdout && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout);
        const pyMatches = Array.isArray(parsed) ? parsed : parsed.findings || [];
        const pyErrors = parsed.errors || [];
        for (const err of pyErrors) {
          errors.push(`[AST Fallback Error] ${err}`);
        }
        for (const m of pyMatches) {
          const normFile = m.file.replaceAll('\\', '/');
          const fp = computeFindingFingerprint(m.ruleId, normFile, m.line, m.message);
          findings.push({
            ruleId: m.ruleId,
            level: m.level || 'error',
            severity: m.severity || 'ERROR',
            file: normFile,
            startLine: m.line,
            endLine: m.line,
            message: m.message,
            fingerprint: fp,
          });
        }
      } catch (jsonErr) {
        errors.push(
          `[AST Fallback Error] Failed to parse Python fallback JSON output: ${jsonErr.message}`,
        );
      }
    }
  } catch (err) {
    errors.push(`[AST Fallback Error] Python execution failed: ${err.message}`);
  }
  return { findings, errors };
}
