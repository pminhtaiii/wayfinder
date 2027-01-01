export const LIMIT_BYTES = 20_000;

const LOCKFILES = new Set(['bun.lock', 'bun.lockb', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'uv.lock', 'yarn.lock']);
const TEST_ROOTS = ['tests/', 'apps/api/test/', 'apps/web/tests/', 'apps/agent/tests/'];
const TEST_CODE = /\.(?:[jt]sx?|[cm][jt]s|py)$/;

export function stagedLimit(path, status) {
  const name = path.toLowerCase();
  if (status === 'M' && name === 'docs/security/dependency-advisories.md') return 30_000;
  if (/^\.agents\/skills\/[^/]+\/.+\.md$/.test(name)) return 50_000;
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(name)) return 50_000;
  if (/^\.specify\/scripts\/powershell\/[^/]+\.ps1$/.test(name)) return 40_000;
  return LIMIT_BYTES;
}

function exclusion(path, basename) {
  if (LOCKFILES.has(basename)) return 'lockfile';
  if (path === 'config/secret-scan-exemptions.json') return 'secret-scan configuration';
  if (path.startsWith('specs/')) return 'specification';
  if (path.split('/').includes('node_modules')) return 'dependency';
  if (/^(?:dist|coverage)\//.test(path)) return 'build output';
  if (/\.(?:generated|g)\.[^.]+$/.test(basename)) return 'generated file';
  if (path.startsWith('tests/') && !TEST_CODE.test(basename)) return 'test data';
  return null;
}

// Test runners and their configuration execute tooling, even when kept beside suites.
function isTestCode(path, basename) {
  if (!TEST_CODE.test(basename) || path.startsWith('scripts/')) return false;
  if (/^(?:jest|playwright)(?:\..+)?\.config\./.test(basename)) return false;
  if (/\.(?:spec|test|e2e-spec)\.[^.]+$/.test(basename)) return true;
  if (/^(?:test_.*|.*_test)\.py$/.test(basename)) return true;
  if (/^(?:(?:test[-_])?runner|run(?:[-_].+)?)\.[^.]+$/.test(basename)) return false;
  return TEST_ROOTS.some(root => path.startsWith(root));
}

export function classifyFile(path, status = 'M', binary = false) {
  const normalized = path.toLowerCase();
  if (normalized.startsWith('context/')) return { category: 'context', limit: LIMIT_BYTES, reason: null };
  const basename = normalized.split('/').at(-1);
  const reason = exclusion(normalized, basename) ?? (binary ? 'binary' : null);
  if (reason) return { category: 'excluded', limit: null, reason };
  if (isTestCode(normalized, basename)) return { category: 'test', limit: LIMIT_BYTES, reason: null };
  return { category: 'implementation', limit: stagedLimit(normalized, status), reason: null };
}

export function sizeSeverity(policy, bytes) {
  if (policy.category === 'excluded') return 'excluded';
  if (bytes > policy.limit) return policy.category === 'test' ? 'warning' : 'blocker';
  if (policy.category !== 'test' && policy.limit === LIMIT_BYTES && bytes >= 18_000) return 'advisory';
  return 'quiet';
}
