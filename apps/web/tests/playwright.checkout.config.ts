import { defineConfig } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// Playwright's HTTP request client accepts Secure session cookies on localhost.
const web = 'http://localhost:3410';
const api = 'http://127.0.0.1:3411';

export default defineConfig({
  testMatch: 'checkout.pipeline.ts',
  outputDir: path.resolve(__dirname, '../../../.agent-work/test_results/checkout'),
  workers: 1,
  timeout: 180_000,
  use: { baseURL: web, channel: 'chrome' },
  webServer: [
    {
      command:
        'node -r ts-node/register/transpile-only -r tsconfig-paths/register ../web/tests/checkout-api.cjs',
      cwd: path.resolve(__dirname, '../../api'),
      url: api + '/observations',
      timeout: 600_000,
      stdout: 'pipe',
      reuseExistingServer: false,
      env: { NODE_ENV: 'test' },
    },
    {
      command: 'node node_modules/next/dist/bin/next dev -H 127.0.0.1 -p 3410',
      cwd: path.resolve(__dirname, '..'),
      url: web + '/api/auth/csrf',
      timeout: 600_000,
      stdout: 'pipe',
      reuseExistingServer: false,
      env: {
        API_URL: api,
        NEXT_PUBLIC_API_URL: api,
        NEXT_PUBLIC_FEATURE_FLAG_BOOKING_READINESS: 'true',
        NEXT_PUBLIC_FEATURE_FLAG_CHAT_HANDOFF: 'true',
        NEXTAUTH_URL: web,
        NEXTAUTH_SECRET: randomBytes(32).toString('hex'),
        NEXT_TELEMETRY_DISABLED: '1',
      },
    },
  ],
});
