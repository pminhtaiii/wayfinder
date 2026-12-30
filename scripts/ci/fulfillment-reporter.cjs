const { writeFileSync } = require('node:fs');

function variantOf(test) {
  return /^\[(A\d{2}(?:\.[a-z0-9-]+)?)\](?:\s|$)/.exec(test.title)?.[1];
}

function cleanBrowserOutcome(test, result) {
  return (
    test.expectedStatus === 'passed' &&
    test.results.length === 1 &&
    result === test.results[0] &&
    result.status === 'passed' &&
    result.retry === 0 &&
    !result.attachments?.length &&
    !result.stdout?.length &&
    !result.stderr?.length &&
    result.annotations?.some(
      (note) => note.type === 'fulfillment-cleanup' && note.description === 'complete',
    )
  );
}

// Emit only approved identifiers. Do not serialize browser payloads or exceptions.
function publish(tests, browser) {
  const required = JSON.parse(process.env.FULFILLMENT_VARIANTS);
  const missing = new Set(required);
  if (!missing.size || tests.length !== required.length)
    throw Error('Incomplete fulfillment selection');
  for (const test of tests) {
    const variant = variantOf(test);
    if (!missing.delete(variant)) throw Error('Unexpected fulfillment case');
    if (browser) {
      if (!cleanBrowserOutcome(test, test.results[0])) {
        throw Error('Missing clean browser outcome');
      }
    } else if (
      test.status !== 'passed' ||
      test.invocations !== 1 ||
      (variant === 'A20' && (!Number.isFinite(test.duration) || test.duration < 130000))
    ) {
      throw Error('Missing controlled integration outcome');
    }
  }
  if (missing.size) throw Error('Incomplete fulfillment selection');
  const cases = required.map((variant) => ({ variant, status: 'passed', retry: 0 }));
  writeFileSync(
    process.env.FULFILLMENT_EVIDENCE,
    JSON.stringify({
      run: process.env.FULFILLMENT_ACCEPTANCE_RUN,
      cleanup: 'complete',
      cases,
    }),
    { flag: 'wx', mode: 0o600 },
  );
}

module.exports = class FulfillmentReporter {
  printsToStdio() {
    return true;
  }
  onBegin(_config, suite) {
    this.tests = suite.allTests();
    this.inventory = import('./fulfillment-evidence.mjs');
  }
  onTestEnd(test, result) {
    const variant = variantOf(test);
    const status = cleanBrowserOutcome(test, result) ? 'passed' : 'failed';
    // Playwright does not await onTestEnd. Flush the last line before publishing.
    this.progress = this.inventory.then(({ requiredVariants }) => {
      if (requiredVariants.includes(variant)) {
        process.stdout.write(`FULFILLMENT ${variant} ${status}\n`);
      }
    });
    return this.progress;
  }
  async onEnd(result) {
    await this.progress;
    if (result.status !== 'passed') throw Error('Controlled browser run failed');
    publish(this.tests, true);
  }
  async onTestCaseResult(_suite, test) {
    const variant = variantOf(test);
    const { requiredVariants } = await import('./fulfillment-evidence.mjs');
    if (variant !== 'A20' && !requiredVariants.includes(variant)) return;
    const passed = test.status === 'passed' && test.invocations === 1 &&
      (variant !== 'A20' || test.duration >= 130000);
    process.stdout.write(`FULFILLMENT ${variant} ${passed ? 'passed' : 'failed'}\n`);
    if (passed) return;
    const message = test.failureMessages?.[0] ?? '';
    const location = /\b((?:authorization|capture|supplier)-cases|fulfillment-(?:payment-lifecycle|reconciliation|provider-timeout)\.e2e-spec|bootstrap|journal)\.ts:(\d{1,4}):\d+/.exec(message);
    if (location) process.stdout.write(`LOCATION ${variant} ${location[1]}.ts:${location[2]}\n`);
  }
  onRunComplete(_contexts, result) {
    if (result.testResults.length !== 1 || result.numFailedTestSuites || result.wasInterrupted) {
      throw Error('Controlled integration run failed');
    }
    publish(result.testResults[0].testResults, false);
  }
};
