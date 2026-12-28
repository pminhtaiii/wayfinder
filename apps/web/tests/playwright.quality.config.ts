import { defineConfig } from '@playwright/test';
import { qualityOrigin as origin } from './system/web-origin';
import base from './playwright.config';

if (
  process.env.QUALITY_032 !== 'true' ||
  process.env.T093_REAL_FLOW !== 'true' ||
  process.env.PLAYWRIGHT_FRONTEND_ONLY === 'true' ||
  !/^postgresql:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d+\/quality032$/.test(
    process.env.DATABASE_URL ?? '',
  ) ||
  !/^redis:\/\/127\.0\.0\.1:\d+\/1$/.test(process.env.REDIS_URL ?? '') ||
  !Array.isArray(base.webServer) ||
  base.webServer.length !== 4
) {
  throw Error('Use node scripts/ci/run-quality.mjs for isolated system tests');
}

const chat = process.env.QUALITY_LANE === 'chat';
const needsAgent = chat || process.env.QUALITY_LANE === 'replay';
const intake = process.env.QUALITY_LANE === 'intake';
const servers = base.webServer.filter(
  (server) => needsAgent || !/uvicorn|mimo_server/.test(server.command),
);

export default defineConfig({
  ...base,
  timeout: chat || intake ? base.timeout : 180000,
  globalSetup: needsAgent ? undefined : './system/quality-setup.ts',
  testMatch: chat
    ? '**/chat-t093-real-flow.spec.ts'
    : intake
      ? '**/chat-*.spec.ts'
      : '**/system/*.spec.ts',
  retries: 0,
  forbidOnly: true,
  use: { ...base.use, baseURL: origin, trace: 'off', screenshot: 'off', video: 'off' },
  webServer: servers.map((server) => ({
    ...server,
    ...(server.command.includes('next dev')
      ? { command: 'node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3000' }
      : {}),
    ...(!needsAgent && server.command.includes('t093-server')
      ? {
          command:
            'node -r ts-node/register/transpile-only -r tsconfig-paths/register test/quality-server.ts',
          url: 'http://127.0.0.1:3001/test/quality/ready',
        }
      : {}),
    reuseExistingServer: false,
    env: {
      ...server.env,
      REDIS_URL: process.env.REDIS_URL!,
      FRONTEND_URL: origin,
      NEXTAUTH_URL: origin,
      NEXT_TELEMETRY_DISABLED: '1',
    },
  })),
});
