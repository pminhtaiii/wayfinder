import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runQuality } from '../../../scripts/ci/run-quality.mjs';

const [mode, ...playwrightArgs] = process.argv.slice(2);
if (mode !== 'interface' && mode !== 'system') {
  process.stderr.write('Usage: node scripts/run-playwright.mjs <interface|system>\n');
  process.exit(2);
}

// Only explicit discovery can use the ordinary Playwright config. Normalize
// option values so no extra file selectors or config flags can be forwarded.
let args = ['tests/characterization/', ...playwrightArgs];
const env = {
  ...process.env,
  PLAYWRIGHT_FRONTEND_ONLY: mode === 'interface' ? 'true' : 'false',
  T093_REAL_FLOW: mode === 'system' ? 'true' : 'false',
};
if (mode === 'system') {
  const { values } = parseArgs({
    args: playwrightArgs,
    options: {
      list: { type: 'boolean' },
      grep: { type: 'string', short: 'g' },
      'grep-invert': { type: 'string' },
      project: { type: 'string' },
      headed: { type: 'boolean' },
      reporter: { type: 'string', default: 'list' },
      retries: { type: 'string', default: '0' },
    },
  });
  const { list, retries, reporter, ...filters } = values;
  if (retries !== '0') throw Error('System tests require zero retries');
  if (
    !reporter
      .split(',')
      .every((name) => ['list', 'line', 'dot', 'json', 'junit', 'html', 'github'].includes(name))
  ) {
    throw Error('Use a built-in system test reporter');
  }
  const options = Object.entries(filters).map(([name, value]) =>
    value === true ? '--' + name : '--' + name + '=' + value,
  );
  if (!list) {
    await runQuality(['chat-t093-real-flow.spec.ts'], reporter, options);
    process.exit(0);
  }
  delete env.DATABASE_URL;
  delete env.REDIS_URL;
  args = ['tests/chat-t093-real-flow.spec.ts', '--list', '--reporter=' + reporter, ...options];
}

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const playwrightCli = require.resolve('@playwright/test/cli');
const result = spawnSync(
  process.execPath,
  [playwrightCli, 'test', '--config=tests/playwright.config.ts', ...args],
  {
    cwd: webRoot,
    env,
    stdio: 'inherit',
  },
);

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
