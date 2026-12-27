import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultRepoRoot = fileURLToPath(new URL('../../../', import.meta.url));

export const DEFAULT_WORKSPACES = ['apps/agent', 'apps/api', 'apps/web', 'packages/shared'];

export const DEFAULT_MIN_COUNTS = {
  'apps/agent': 30,
  'apps/api': 20,
  'apps/web': 20,
  'packages/shared': 1,
};

export const DEFAULT_EXTENSIONS = new Set(['.py', '.ts', '.tsx', '.js', '.mjs']);

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.git',
]);

/**
 * Recursively counts target source files across target workspaces.
 * Fails closed if any workspace falls below expected file count.
 */
export function calculateFileCensus(options = {}) {
  const rootDir = options.rootDir ? resolve(options.rootDir) : defaultRepoRoot;
  const workspaces = options.workspaces || DEFAULT_WORKSPACES;
  const minCounts = options.minCounts || DEFAULT_MIN_COUNTS;
  const targetExtensions = options.targetExtensions
    ? new Set(options.targetExtensions)
    : DEFAULT_EXTENSIONS;
  const ignoredDirs = options.ignoredDirs ? new Set(options.ignoredDirs) : DEFAULT_IGNORED_DIRS;

  const workspaceCounts = {};
  const fileList = [];
  const errors = [];

  for (const ws of workspaces) {
    const wsDir = resolve(rootDir, ws);
    if (!existsSync(wsDir)) {
      errors.push(`[Census Failure] Workspace directory does not exist: ${ws}`);
      workspaceCounts[ws] = 0;
      continue;
    }

    let count = 0;

    const walk = (currentDir) => {
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true });
      } catch (err) {
        errors.push(`[Census Error] Cannot read directory ${currentDir}: ${err.message}`);
        return;
      }

      for (const entry of entries) {
        const name = entry.name;
        if (ignoredDirs.has(name)) continue;

        const fullPath = join(currentDir, name);
        const relToRoot = relative(rootDir, fullPath).replaceAll('\\', '/');

        // Exclude test fixture directory
        if (relToRoot.includes('tests/security/sast/fixtures')) continue;

        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          const ext = extname(name).toLowerCase();
          if (targetExtensions.has(ext)) {
            count += 1;
            fileList.push(relToRoot);
          }
        }
      }
    };

    walk(wsDir);
    workspaceCounts[ws] = count;

    const minRequired = minCounts[ws];
    if (minRequired !== undefined && count < minRequired) {
      errors.push(
        `[Census Failure] Workspace ${ws} file count (${count}) is below required minimum (${minRequired})`,
      );
    }
  }

  const totalFiles = Object.values(workspaceCounts).reduce((sum, c) => sum + c, 0);
  const passed = errors.length === 0;

  return {
    passed,
    totalFiles,
    workspaceCounts,
    errors,
    fileList,
  };
}

/**
 * Resolves target files for SAST scan in either 'full' or 'diff' mode.
 */
export function resolveTargetFiles(options = {}) {
  const rootDir = options.rootDir ? resolve(options.rootDir) : defaultRepoRoot;
  const mode = options.mode || 'full';
  const workspaces = options.workspaces || DEFAULT_WORKSPACES;
  const targetExtensions = options.targetExtensions
    ? new Set(options.targetExtensions)
    : DEFAULT_EXTENSIONS;
  const ignoredDirs = options.ignoredDirs ? new Set(options.ignoredDirs) : DEFAULT_IGNORED_DIRS;

  if (mode === 'diff') {
    let diffOutput = options.gitDiffOutput;
    const errors = [];
    if (diffOutput === undefined) {
      const execFn = options.execFn || spawnSync;
      const base = options.diffBase || 'origin/main...HEAD';
      let res;
      let gitSuccess = false;
      try {
        res = execFn('git', ['diff', '--name-only', '--diff-filter=ACMRTUXB', base], {
          cwd: rootDir,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        });
        if (res && res.status === 0 && !res.error) {
          gitSuccess = true;
          diffOutput = res.stdout || '';
        }
      } catch (err) {
        res = { error: err };
      }

      if (!gitSuccess) {
        const errMsg =
          res?.error?.message ||
          res?.stderr?.trim() ||
          `git command exited with status ${res?.status ?? 'unknown'}`;
        errors.push(`[Git Diff Error] Failed to determine git diff files: ${errMsg}`);
        return {
          mode: 'diff',
          files: [],
          workspaces,
          passed: false,
          errors,
        };
      }
    }

    const lines = (diffOutput || '')
      .split(/\r?\n/)
      .map((l) => l.trim().replaceAll('\\', '/'))
      .filter((l) => l.length > 0);

    const filtered = lines.filter((relPath) => {
      const inWorkspace = workspaces.some((ws) => relPath === ws || relPath.startsWith(`${ws}/`));
      if (!inWorkspace) return false;

      const ext = extname(relPath).toLowerCase();
      if (!targetExtensions.has(ext)) return false;

      const pathParts = relPath.split('/');
      if (pathParts.some((part) => ignoredDirs.has(part))) return false;

      if (relPath.includes('tests/security/sast/fixtures')) return false;

      return true;
    });

    return {
      mode: 'diff',
      files: filtered,
      workspaces,
      passed: true,
      errors: [],
    };
  }

  const census = calculateFileCensus({
    rootDir,
    workspaces,
    targetExtensions,
    ignoredDirs,
  });

  return {
    mode: 'full',
    files: census.fileList,
    workspaces,
    passed: census.passed,
    errors: census.errors,
  };
}
