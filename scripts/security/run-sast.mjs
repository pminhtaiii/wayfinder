import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runSastScan } from './sast/scan.mjs';
import { defaultRepoRoot } from './sast/targets.mjs';

export { runSastScan };
export { runAstFallbackScan } from './sast/fallback.mjs';
export * from './sast/policy.mjs';
export * from './sast/rules.mjs';
export { parseSarifResults } from './sast/sarif.mjs';
export {
  DEFAULT_WORKSPACES,
  DEFAULT_MIN_COUNTS,
  DEFAULT_EXTENSIONS,
  DEFAULT_IGNORED_DIRS,
  calculateFileCensus,
  resolveTargetFiles,
} from './sast/targets.mjs';

const __filename = fileURLToPath(import.meta.url);
export const DEFAULT_SNAPSHOT_DIR = resolve(defaultRepoRoot, 'tests/security/sast/snapshots');

/**
 * Main CLI entry point.
 */
export function main(argv = process.argv.slice(2), dependencies = {}) {
  const rootDir = dependencies.rootDir || defaultRepoRoot;
  const exitFn = dependencies.exitFn || process.exit;
  /* eslint-disable no-console */
  const logFn = dependencies.logFn || console.log;
  const errFn = dependencies.errFn || console.error;
  /* eslint-enable no-console */
  const execFn = dependencies.execFn;

  let mode = 'full';
  let sarifOutput = null;
  let baseline = undefined;
  let exceptions = undefined;
  let strictScanner = false;
  const configs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') {
      const val = argv[++i];
      if (val !== 'full' && val !== 'diff') {
        errFn(`Invalid mode "${val}". Must be "full" or "diff".`);
        return exitFn(1);
      }
      mode = val;
    } else if (arg === '--sarif-output') {
      sarifOutput = argv[++i];
    } else if (arg === '--baseline') {
      baseline = argv[++i];
    } else if (arg === '--exceptions') {
      exceptions = argv[++i];
    } else if (arg === '--config') {
      configs.push(argv[++i]);
    } else if (arg === '--strict-scanner') {
      strictScanner = true;
    } else {
      errFn(`Unknown option: ${arg}`);
      return exitFn(1);
    }
  }

  logFn('===============================================================');
  logFn('            STATIC APPLICATION SECURITY TESTING (SAST)         ');
  logFn('===============================================================');
  logFn(`Mode:        ${mode}`);
  if (sarifOutput) logFn(`SARIF Dest:  ${sarifOutput}`);
  if (baseline) logFn(`Baseline:    ${baseline}`);
  if (exceptions) logFn(`Exceptions:  ${exceptions}`);

  const scanOptions = {
    rootDir,
    mode,
    sarifOutput,
    baseline,
    exceptions,
    strictScanner,
    configs: configs.length > 0 ? configs : undefined,
  };
  if (execFn) scanOptions.execFn = execFn;

  const result = runSastScan(scanOptions);

  logFn('---------------------------------------------------------------');
  logFn(`Census Total: ${result.census?.totalFiles ?? 0} files scanned across workspaces`);
  for (const [ws, count] of Object.entries(result.census?.workspaceCounts ?? {})) {
    logFn(`  - ${ws}: ${count} files`);
  }
  logFn(`Total Findings:       ${result.findings?.length ?? 0}`);
  logFn(`Baselined Findings:   ${result.baselinedCount ?? 0}`);
  logFn(`Excepted Findings:    ${result.exceptedCount ?? 0}`);
  logFn(`Unbaselined Findings: ${result.unbaselinedFindings?.length ?? 0}`);
  logFn('---------------------------------------------------------------');

  if (result.passed) {
    logFn('>>> [SAST VERDICT]: PASSED (exit code 0)');
    logFn('===============================================================');
    return exitFn(0);
  } else {
    errFn('>>> [SAST VERDICT]: FAILED (exit code 1)');
    for (const err of result.errors) {
      errFn(`  - ${err}`);
    }
    logFn('===============================================================');
    return exitFn(1);
  }
}

// Direct CLI invocation
const isMain =
  process.argv[1] &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  main();
}
