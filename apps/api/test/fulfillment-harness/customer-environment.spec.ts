import { buildApplicationEnvironments } from './bootstrap';

describe('controlled checkout prerequisites', () => {
  const original = process.env.FULFILLMENT_ACCEPTANCE_RUN;

  afterEach(() => {
    if (original === undefined) delete process.env.FULFILLMENT_ACCEPTANCE_RUN;
    else process.env.FULFILLMENT_ACCEPTANCE_RUN = original;
  });

  it.each([true, false])('scopes booking readiness to acceptance runs (%s)', (enabled) => {
    if (enabled) process.env.FULFILLMENT_ACCEPTANCE_RUN = 'run-customer';
    else delete process.env.FULFILLMENT_ACCEPTANCE_RUN;
    const { api, web } = buildApplicationEnvironments({
      runId: 'run-customer',
      databaseUrl: 'postgresql://127.0.0.1:5432/fulfillment_recovery_test',
      redisUrl: 'redis://127.0.0.1:6379/0',
      redisPrefix: 'fulfillment:run-customer:',
      providerUrls: {
        stripe: 'http://127.0.0.1:41001',
        supplier: 'http://127.0.0.1:41002',
      },
      applicationCredentials: {
        stripeApiKey: 'sk_test_fixture',
        stripePublishableKey: 'pk_test_fixture',
        stripeWebhookSecret: 'whsec_fixture',
        supplierApiKey: 'duffel_test_fixture',
      },
    });
    expect(api.FEATURE_FLAG_BOOKING_READINESS).toBe(String(enabled));
    expect(api.FEATURE_FLAG_FULFILLMENT_RECOVERY).toBe(String(enabled));
    expect(web.FEATURE_FLAG_FULFILLMENT_RECOVERY).toBe(String(enabled));
  });
});
