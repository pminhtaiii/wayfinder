const { resolve } = require('node:path');

if (!process.env.FULFILLMENT_ACCEPTANCE_RUN || !process.env.FULFILLMENT_OUTPUT) {
  throw Error('Use scripts/ci/run-fulfillment-acceptance.mjs');
}

// Each case owns its in-process driver, simulators, apps and Redis.
// Startup-only smoke has separate discovery.
module.exports = {
  testDir: resolve(__dirname, '../../apps/web/tests'),
  testMatch: '**/fulfillment-recovery.spec.ts',
  outputDir: process.env.FULFILLMENT_OUTPUT,
  forbidOnly: true,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180000,
  reporter: [[resolve(__dirname, 'fulfillment-reporter.cjs')]],
  use: { channel: 'chrome', trace: 'off', video: 'off', screenshot: 'off' },
};
