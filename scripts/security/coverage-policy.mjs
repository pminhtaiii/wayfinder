import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function coverageModuleName(filePath) {
  let normalized = String(filePath).replaceAll('\\', '/');
  const sourceMarker = normalized.lastIndexOf('/src/');
  if (sourceMarker >= 0) normalized = normalized.slice(sourceMarker + 5);
  else {
    const agentMarker = normalized.indexOf('agent/');
    if (agentMarker >= 0) normalized = normalized.slice(agentMarker);
  }
  normalized = normalized.replace(/\.[^.\/]+$/, '').replace(/\/__init__$/, '');
  return normalized.replaceAll('/', '.');
}

function coverageScopeMatches(scope, moduleName) {
  if (scope.endsWith('.*')) return moduleName.startsWith(`${scope.slice(0, -1)}`);
  return moduleName === scope;
}

function coverageFileRecords(coverageData) {
  if (
    coverageData &&
    typeof coverageData === 'object' &&
    coverageData.files &&
    typeof coverageData.files === 'object'
  ) {
    return Object.entries(coverageData.files).map(([filePath, file]) => ({
      moduleName: coverageModuleName(filePath),
      summary: file?.summary && typeof file.summary === 'object' ? file.summary : file,
    }));
  }
  if (typeof coverageData === 'string') {
    return [...coverageData.matchAll(/<class\b([^>]*?)>/g)].map((match) => {
      const attrs = match[1];
      const read = (name) => attrs.match(new RegExp(`${name}="([0-9.]+|[^\"]*)"`))?.[1];
      const lineRate = Number(read('line-rate'));
      const branchRate = Number(read('branch-rate'));
      return {
        moduleName: coverageModuleName(read('filename') || read('name') || ''),
        summary: {
          percent_covered: Number.isFinite(lineRate) ? lineRate * 100 : undefined,
          branch_percent_covered: Number.isFinite(branchRate) ? branchRate * 100 : undefined,
        },
      };
    });
  }
  return [];
}

function ratioOrPercent(summary, coveredNames, totalNames, percentNames, zeroTotalPercent = null) {
  const covered = coveredNames
    .map((name) => summary?.[name])
    .find((value) => Number.isFinite(value));
  const total = totalNames.map((name) => summary?.[name]).find((value) => Number.isFinite(value));
  if (Number.isFinite(covered) && Number.isFinite(total) && total >= 0) {
    if (total === 0 && zeroTotalPercent === null) return null;
    if (total === 0) return { covered: 0, total: 1, percent: zeroTotalPercent };
    return { covered, total, percent: (covered / total) * 100 };
  }
  const percent = percentNames
    .map((name) => summary?.[name])
    .find((value) => Number.isFinite(value));
  if (Number.isFinite(percent)) return { covered: percent, total: 1, percent };
  return null;
}

function evaluateCoverageScopes(coverageData, policy) {
  const errors = [];
  const scopes = {};
  const records = coverageFileRecords(coverageData);
  for (const scope of policy.modules) {
    const matching = records.filter(({ moduleName }) => coverageScopeMatches(scope, moduleName));
    if (matching.length === 0) {
      errors.push(`[Coverage Failure] Scope ${scope} has no covered files`);
      continue;
    }
    const statement = matching.map(({ summary }) =>
      ratioOrPercent(
        summary,
        ['covered_lines', 'covered_statements'],
        ['num_statements', 'num_lines'],
        ['percent_covered'],
        100,
      ),
    );
    const branch = matching.map(({ summary }) =>
      ratioOrPercent(
        summary,
        ['covered_branches'],
        ['num_branches'],
        ['branch_percent_covered', 'percent_covered_branches'],
        100,
      ),
    );
    if (statement.some((value) => value === null) || branch.some((value) => value === null)) {
      errors.push(
        `[Coverage Failure] Scope ${scope} is missing measurable statement or branch coverage`,
      );
      continue;
    }
    const statementTotal = statement.reduce((sum, value) => sum + value.total, 0);
    const statementCovered = statement.reduce((sum, value) => sum + value.covered, 0);
    const branchTotal = branch.reduce((sum, value) => sum + value.total, 0);
    const branchCovered = branch.reduce((sum, value) => sum + value.covered, 0);
    for (let index = 0; index < matching.length; index += 1) {
      const moduleName = matching[index].moduleName;
      if (statement[index].percent < policy.thresholds.statements) {
        errors.push(
          `[Coverage Failure] Scope ${scope} module ${moduleName} statement coverage ${statement[index].percent.toFixed(1)}% is below required minimum ${policy.thresholds.statements.toFixed(1)}%`,
        );
      }
      if (branch[index].percent < policy.thresholds.branches) {
        errors.push(
          `[Coverage Failure] Scope ${scope} module ${moduleName} branch coverage ${branch[index].percent.toFixed(1)}% is below required minimum ${policy.thresholds.branches.toFixed(1)}%`,
        );
      }
    }
    const metrics = {
      statementCoverage: (statementCovered / statementTotal) * 100,
      branchCoverage: (branchCovered / branchTotal) * 100,
      files: matching.length,
    };
    scopes[scope] = metrics;
    if (metrics.statementCoverage < policy.thresholds.statements)
      errors.push(
        `[Coverage Failure] Scope ${scope} statement coverage ${metrics.statementCoverage.toFixed(1)}% is below required minimum ${policy.thresholds.statements.toFixed(1)}%`,
      );
    if (metrics.branchCoverage < policy.thresholds.branches)
      errors.push(
        `[Coverage Failure] Scope ${scope} branch coverage ${metrics.branchCoverage.toFixed(1)}% is below required minimum ${policy.thresholds.branches.toFixed(1)}%`,
      );
  }
  return { passed: errors.length === 0, errors, metrics: scopes };
}

function aggregateCoverageFromFiles(coverageData) {
  const records = coverageFileRecords(coverageData);
  if (records.length === 0) return null;
  const statements = records.map(({ summary }) =>
    ratioOrPercent(
      summary,
      ['covered_lines', 'covered_statements'],
      ['num_statements', 'num_lines'],
      ['percent_covered'],
      100,
    ),
  );
  const branches = records.map(({ summary }) =>
    ratioOrPercent(
      summary,
      ['covered_branches'],
      ['num_branches'],
      ['branch_percent_covered', 'percent_covered_branches'],
      100,
    ),
  );
  if (statements.some((value) => value === null) || branches.some((value) => value === null))
    return null;
  const statementTotal = statements.reduce((sum, value) => sum + value.total, 0);
  const branchTotal = branches.reduce((sum, value) => sum + value.total, 0);
  return {
    statementCoverage:
      (statements.reduce((sum, value) => sum + value.covered, 0) / statementTotal) * 100,
    branchCoverage: (branches.reduce((sum, value) => sum + value.covered, 0) / branchTotal) * 100,
  };
}

export function normalizeCoveragePolicy(policy) {
  if (
    !policy ||
    typeof policy !== 'object' ||
    Array.isArray(policy) ||
    !policy.thresholds ||
    !Array.isArray(policy.modules) ||
    policy.modules.length === 0
  ) {
    return { policy: null, errors: ['[Fail-Closed] Invalid coverage policy shape'] };
  }
  const { statements, branches } = policy.thresholds;
  if (
    !Number.isFinite(statements) ||
    !Number.isFinite(branches) ||
    statements < 0 ||
    statements > 100 ||
    branches < 0 ||
    branches > 100
  ) {
    return { policy: null, errors: ['[Fail-Closed] Invalid coverage policy thresholds'] };
  }
  if (policy.modules.some((scope) => typeof scope !== 'string' || !scope.trim())) {
    return { policy: null, errors: ['[Fail-Closed] Invalid coverage policy scope'] };
  }
  return {
    policy: {
      ...policy,
      thresholds: { statements, branches },
      modules: [...policy.modules],
    },
    errors: [],
  };
}

export function loadCoveragePolicy(
  policyPath = resolve(
    fileURLToPath(new URL('../../tests/security/coverage-policy.json', import.meta.url)),
  ),
) {
  try {
    return normalizeCoveragePolicy(JSON.parse(readFileSync(policyPath, 'utf8')));
  } catch (error) {
    return {
      policy: null,
      errors: [`[Fail-Closed] Failed to load coverage policy: ${error.message}`],
    };
  }
}

/**
 * Evaluates test coverage metrics against thresholds:
 * statement coverage >= 95.0%, branch coverage >= 90.0%.
 *
 * @param {object|string} coverageData JSON object or Cobertura XML string
 * @returns {{ passed: boolean, errors: string[], metrics: { statementCoverage: number, branchCoverage: number } }}
 */
export function evaluateCoverage(coverageData, options = {}) {
  const errors = [];
  let stmt = 0;
  let branch = 0;

  if (typeof coverageData === 'string') {
    // Parse Cobertura XML format
    const lineRateMatch = coverageData.match(/line-rate="([0-9.]+)"/);
    const branchRateMatch = coverageData.match(/branch-rate="([0-9.]+)"/);

    if (!lineRateMatch && !branchRateMatch) {
      errors.push('[Coverage Error] Could not parse line-rate or branch-rate from coverage XML');
    } else {
      if (lineRateMatch) {
        stmt = Math.round(parseFloat(lineRateMatch[1]) * 1000) / 10;
      }
      if (branchRateMatch) {
        branch = Math.round(parseFloat(branchRateMatch[1]) * 1000) / 10;
      }
    }
  } else if (coverageData && typeof coverageData === 'object') {
    // Extract statement coverage
    if (typeof coverageData.statementCoverage === 'number') {
      stmt = coverageData.statementCoverage;
    } else if (coverageData.statements && typeof coverageData.statements.pct === 'number') {
      stmt = coverageData.statements.pct;
    } else if (coverageData.totals && typeof coverageData.totals.percent_covered === 'number') {
      stmt = coverageData.totals.percent_covered;
    } else if (
      coverageData.total &&
      coverageData.total.statements &&
      typeof coverageData.total.statements.pct === 'number'
    ) {
      stmt = coverageData.total.statements.pct;
    } else if (
      coverageData.total &&
      coverageData.total.lines &&
      typeof coverageData.total.lines.pct === 'number'
    ) {
      stmt = coverageData.total.lines.pct;
    }

    // Extract branch coverage
    if (typeof coverageData.branchCoverage === 'number') {
      branch = coverageData.branchCoverage;
    } else if (coverageData.branches && typeof coverageData.branches.pct === 'number') {
      branch = coverageData.branches.pct;
    } else if (
      coverageData.totals &&
      typeof coverageData.totals.branch_percent_covered === 'number'
    ) {
      branch = coverageData.totals.branch_percent_covered;
    } else if (
      coverageData.total &&
      coverageData.total.branches &&
      typeof coverageData.total.branches.pct === 'number'
    ) {
      branch = coverageData.total.branches.pct;
    }
  } else {
    return {
      passed: false,
      errors: ['[Coverage Error] Invalid coverage report format'],
      metrics: { statementCoverage: 0, branchCoverage: 0 },
    };
  }

  // coverage.py JSON reports expose the authoritative per-file counts under
  // `files`; derive aggregate rates when the report has no top-level totals.
  if (
    coverageData &&
    typeof coverageData === 'object' &&
    coverageData.files &&
    typeof coverageData.files === 'object'
  ) {
    const aggregate = aggregateCoverageFromFiles(coverageData);
    const hasStatementTotal =
      coverageData.statementCoverage !== undefined ||
      coverageData.statements ||
      coverageData.totals?.percent_covered !== undefined ||
      coverageData.total?.statements ||
      coverageData.total?.lines;
    const hasBranchTotal =
      coverageData.branchCoverage !== undefined ||
      coverageData.branches ||
      coverageData.totals?.branch_percent_covered !== undefined ||
      coverageData.total?.branches;
    if (aggregate && !hasStatementTotal) stmt = aggregate.statementCoverage;
    if (aggregate && !hasBranchTotal) branch = aggregate.branchCoverage;
  }

  if (stmt < 95.0) {
    errors.push(
      `[Coverage Failure] Statement (statement) coverage ${stmt.toFixed(1)}% is below required minimum 95.0%`,
    );
  }
  if (branch < 90.0) {
    errors.push(
      `[Coverage Failure] Branch (branch) coverage ${branch.toFixed(1)}% is below required minimum 90.0%`,
    );
  }

  let scopes = {};
  if (options.policy) {
    const scoped = evaluateCoverageScopes(coverageData, options.policy);
    errors.push(...scoped.errors);
    scopes = scoped.metrics;
  }

  return {
    passed: errors.length === 0,
    errors,
    metrics: {
      statementCoverage: stmt,
      branchCoverage: branch,
      ...(options.policy ? { scopes } : {}),
    },
  };
}
