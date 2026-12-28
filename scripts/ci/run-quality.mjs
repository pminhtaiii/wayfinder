import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withStorage } from './quality-storage.mjs';

const groups = {
  chat: ['chat-t093-real-flow.spec.ts'],
  replay: ['chat-replay.spec.ts'],
  intake: [
    'chat-booking-readiness.spec.ts',
    'chat-direct-stream.spec.ts',
    'chat-checkout-handoff.spec.ts',
  ],
  booking: ['profile-ownership.spec.ts', 'search-intent.spec.ts', 'cancellation-refund.spec.ts'],
};
export function runQuality(selectors, reporter = 'list', options = []) {
  const lane = Object.keys(groups).find((key) =>
    selectors.every((name) => groups[key].includes(name)),
  );
  if (!selectors.length || !lane) {
    throw Error('Select filenames from one lane: ' + JSON.stringify(groups));
  }
  return withStorage(async (storage) => {
    const env = {
      ...process.env,
      ...storage,
      CI: 'true',
      QUALITY_032: 'true',
      T093_REAL_FLOW: 'true',
      PLAYWRIGHT_FRONTEND_ONLY: 'false',
      NEXT_PUBLIC_API_URL: 'http://127.0.0.1:3001',
      NEXT_PUBLIC_FEATURE_FLAG_BOOKING_READINESS: 'true',
      NEXT_PUBLIC_FEATURE_FLAG_CHAT_HANDOFF: 'true',
      NEXT_PUBLIC_AGENT_URL: 'http://127.0.0.1:3002',
      NEXT_TELEMETRY_DISABLED: '1',
      QUALITY_LANE: lane,
      NODE_OPTIONS:
        '--require="' +
        fileURLToPath(new URL('../../tests/ci/node-network-guard.cjs', import.meta.url)).replaceAll(
          '\\',
          '/',
        ) +
        '"',
      PYTHONPATH: fileURLToPath(new URL('../../tests/ci/python', import.meta.url)),
      UV_OFFLINE: '1',
    };
    // Do not let ambient developer credentials override the generated fixture secrets.
    for (const key of Object.keys(env)) {
      if (
        /^(STRIPE_|DUFFEL_|MIMO_|NEXTAUTH_|JWT_|AGENT_SERVICE_API_KEY|ATTESTATION_SECRET|CLAIM_TOKEN_SECRET|CHAT_ENCRYPTION_KEY|CHAT_HANDOFF_SECRET)/i.test(
          key,
        )
      )
        delete env[key];
    }
    env.STRIPE_WEBHOOK_SECRET = 'whsec_' + randomBytes(32).toString('hex');
    function run(app, args) {
      const cwd = fileURLToPath(new URL('../../apps/' + app + '/', import.meta.url));
      const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) throw Error(app + ' step failed: ' + args[1]);
    }
    run('api', ['node_modules/prisma/build/index.js', 'migrate', 'deploy']);
    run('api', ['--import', 'tsx', 'prisma/seed/airports.ts']);
    // Keep route compilation out of timed browser requests in every controlled lane.
    run('web', ['node_modules/next/dist/bin/next', 'build']);
    run('web', [
      'node_modules/@playwright/test/cli.js',
      'test',
      '--config=tests/playwright.quality.config.ts',
      '--retries=0',
      '--reporter=' + reporter,
      ...options,
      ...selectors,
    ]);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runQuality(process.argv.slice(2));
}
