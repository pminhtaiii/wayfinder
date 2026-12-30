const { relative, sep } = require('node:path');
const { writeFileSync } = require('node:fs');

// Keep only static case names and outcomes. Never serialize browser payloads or errors.
module.exports = class JourneyReporter {
  onBegin(config, suite) {
    this.root = config.rootDir;
    this.tests = suite.allTests();
  }

  onEnd() {
    const cases = this.tests.map((test) => ({
      name: relative(this.root, test.location.file).split(sep).join('/') + ' / ' + test.title,
      attempts: test.results.map(({ status, retry }) => ({ status, retry })),
    }));
    writeFileSync(process.env.JOURNEY_EVIDENCE, JSON.stringify(cases), { flag: 'wx' });
  }
};
