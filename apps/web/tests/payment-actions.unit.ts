import { statusCases } from './payment-status.cases';
import { resolutionCases } from './payment-resolution.cases';
import { confirmCases } from './payment-confirm.cases';
import { createCases } from './payment-create.cases';
import { createRequire } from 'node:module';
import Module from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, describe, it, mock } from 'node:test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const testRequire = createRequire(import.meta.url);

type MockSession = { accessToken?: string; user?: { id: string; email: string } } | null;
const session: { current: MockSession } = { current: null };
const mockGetServerSession = mock.fn(async (): Promise<MockSession> => session.current);

const resolveModulePath = (specifier: string): string => {
  try {
    return testRequire.resolve(specifier);
  } catch {
    return require.resolve(specifier, {
      paths: [
        path.resolve(__dirname, '../node_modules'),
        path.resolve(process.cwd(), 'node_modules'),
      ],
    });
  }
};

const nextAuthPath = resolveModulePath('next-auth');
const originalNextAuthModule = testRequire.cache[nextAuthPath];
const mockNextAuth = new Module(nextAuthPath);
mockNextAuth.exports = {
  getServerSession: mockGetServerSession,
  default: { getServerSession: mockGetServerSession },
};
testRequire.cache[nextAuthPath] = mockNextAuth;

const serverOnlyPath = resolveModulePath('server-only');
const originalServerOnlyModule = testRequire.cache[serverOnlyPath];
const mockServerOnly = new Module(serverOnlyPath);
mockServerOnly.exports = {};
testRequire.cache[serverOnlyPath] = mockServerOnly;

after(() => {
  if (originalNextAuthModule) {
    testRequire.cache[nextAuthPath] = originalNextAuthModule;
  } else {
    delete testRequire.cache[nextAuthPath];
  }
  if (originalServerOnlyModule) {
    testRequire.cache[serverOnlyPath] = originalServerOnlyModule;
  } else {
    delete testRequire.cache[serverOnlyPath];
  }
});

const originalFetch = globalThis.fetch;
const originalApiUrl = process.env.API_URL;
const originalNextPublicApiUrl = process.env.NEXT_PUBLIC_API_URL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiUrl === undefined) delete process.env.API_URL;
  else process.env.API_URL = originalApiUrl;
  if (originalNextPublicApiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = originalNextPublicApiUrl;
  session.current = null;
  mockGetServerSession.mock.resetCalls();
});

let createPaymentAction: typeof import('../app/checkout/[intentId]/payment/actions').createPaymentAction;
let confirmPaymentAction: typeof import('../app/checkout/[intentId]/payment/actions').confirmPaymentAction;
let getPaymentStatusAction: typeof import('../app/checkout/[intentId]/payment/actions').getPaymentStatusAction;

before(async () => {
  const actionsModule = await import('../app/checkout/[intentId]/payment/actions');
  createPaymentAction = actionsModule.createPaymentAction;
  confirmPaymentAction = actionsModule.confirmPaymentAction;
  getPaymentStatusAction = actionsModule.getPaymentStatusAction;
});

const fixture = {
  it,
  mock,
  session,
  testRequire,
  resolveModulePath,
  createPaymentAction: (input: Parameters<typeof createPaymentAction>[0]) =>
    createPaymentAction(input),
  confirmPaymentAction: (input: Parameters<typeof confirmPaymentAction>[0]) =>
    confirmPaymentAction(input),
  getPaymentStatusAction: (input: string) => getPaymentStatusAction(input),
};
export type PaymentActionFixture = typeof fixture;
describe('Payment Server Actions', () => {
  describe('create', () => createCases(fixture));
  describe('confirm', () => confirmCases(fixture));
  describe('resolution', () => resolutionCases(fixture));
  describe('status', () => statusCases(fixture));
});
