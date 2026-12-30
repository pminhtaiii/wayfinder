// Loaded by the isolated Nest child only. No application route, ledger access
// or wall-clock changes to JWT verification, PostgreSQL leases or providers.
if (process.env.NODE_ENV !== 'test' || !process.env.FULFILLMENT_HARNESS_RUN_ID || !process.send)
  throw Error('Controlled API requires an owned child process');

// Load the same clock instance as the API. The source-only clock test has
// no API entry point, even when a previous build is present on disk.
const path = require('node:path');
const { recoveryClock } =
  process.argv[1] === path.resolve(__dirname, '../../dist/main.js')
    ? require('../../dist/payment-fulfillment/recovery-clock.js')
    : require('../../src/payment-fulfillment/recovery-clock');
let offset = 0;
process.on('message', (command) => {
  if (Number.isSafeInteger(command) && command > 0 && command <= 86400000) {
    offset += command;
    recoveryClock.now = () => new Date(Date.now() + offset);
  } else if (command === 'disable') {
    process.env.FEATURE_FLAG_FULFILLMENT_RECOVERY = 'false';
  } else if (command === 'short-lease') {
    process.env.FULFILLMENT_RECOVERY_LEASE_MS = '10000';
  } else if (command === 'restart-lease') {
    process.env.FULFILLMENT_RECOVERY_LEASE_MS = '60000';
  } else {
    return process.send('invalid');
  }
  process.send('applied');
});
