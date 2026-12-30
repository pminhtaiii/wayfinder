import { fulfillmentRecoveryEnvSchema } from './fulfillment-recovery.config';

describe('fulfillment recovery authorization margin', () => {
  it('preserves the largest safe integer duration in milliseconds', () => {
    const config = fulfillmentRecoveryEnvSchema.parse({
      FEATURE_FLAG_FULFILLMENT_RECOVERY: 'true',
      FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS: '9007199254740991',
    });

    expect(config.FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it('rejects a duration that would silently round down during numeric conversion', () => {
    const result = fulfillmentRecoveryEnvSchema.safeParse({
      FEATURE_FLAG_FULFILLMENT_RECOVERY: 'true',
      FULFILLMENT_RECOVERY_PRE_CREATE_AUTHORIZATION_MARGIN_MS: '9007199254740993',
    });

    expect(result.success).toBe(false);
  });
});
