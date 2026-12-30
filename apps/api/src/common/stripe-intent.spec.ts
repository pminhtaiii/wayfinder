import Stripe from 'stripe';
import { StripeService } from './stripe.service';
import { StripePaymentAdapter } from './stripe-payment.adapter';
import { buildMockPaymentIntent, createAuthoritativeControl } from './stripe-test-fixtures';

describe('StripePaymentAdapter', () => {
  let stripeService: jest.Mocked<StripeService>;
  let adapter: StripePaymentAdapter;

  beforeEach(() => {
    stripeService = {
      retrievePaymentIntent: jest.fn(),
      capturePaymentIntent: jest.fn(),
      cancelPaymentIntent: jest.fn(),
    } as unknown as jest.Mocked<StripeService>;

    adapter = new StripePaymentAdapter(stripeService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('Authoritative observePaymentIntent', () => {
    it('returns the matching checkout secret for resume without including it in evidence', async () => {
      const id = 'pi_resume';
      const secret = id + '_secret_fixture';
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id,
          client_secret: secret,
          status: 'requires_payment_method',
          metadata: { bookingIntentId: 'booking', paymentId: 'payment' },
        }),
      );
      const observation = await adapter.observePaymentIntent(id, createAuthoritativeControl());
      expect(observation.clientSecret === secret).toBe(true);
      const evidence = JSON.stringify(observation, (_, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      );
      expect(evidence.includes(secret)).toBe(false);
      expect(Object.keys(observation)).not.toContain('clientSecret');
    });

    it.each<[string, string, Stripe.PaymentIntent.Status]>([
      ['pi_other', 'pi_other_secret_fixture', 'requires_payment_method'],
      ['pi_resume', 'pi_other_secret_fixture', 'requires_payment_method'],
      ['pi_resume', 'pi_resume_secret_', 'requires_payment_method'],
      ['pi_resume', 'pi_resume_secret_fixture', 'succeeded'],
    ])(
      'withholds unrelated, invalid or completed checkout secrets (%#)',
      async (id, secret, status) => {
        stripeService.retrievePaymentIntent.mockResolvedValue(
          buildMockPaymentIntent({
            id,
            client_secret: secret,
            status,
            metadata: { bookingIntentId: 'booking', paymentId: 'payment' },
          }),
        );
        const observation = await adapter.observePaymentIntent(
          'pi_resume',
          createAuthoritativeControl(),
        );
        expect(observation.clientSecret === undefined).toBe(true);
      },
    );

    beforeEach(() => {
      stripeService.extractAuthorizationExpiry = jest.fn().mockReturnValue(null);
    });

    it('observes capturable intent and extracts raw linkage, capturable=true, actual expiry, outcome=CONFIRMED', async () => {
      const captureBeforeDate = new Date(Date.now() + 86400000);
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_obs_1',
          status: 'requires_capture',
          amount: 15000,
          amount_capturable: 15000,
          currency: 'usd',
          client_secret: 'pi_obs_1_secret',
          customer: 'cus_test_123',
          metadata: {
            bookingIntentId: 'bi_test_456',
            paymentId: 'pay_test_789',
          },
        }),
      );
      stripeService.extractAuthorizationExpiry.mockReturnValue(captureBeforeDate);

      const control = createAuthoritativeControl();
      const observation = await adapter.observePaymentIntent('pi_obs_1', control);

      expect(stripeService.retrievePaymentIntent).toHaveBeenCalledWith('pi_obs_1');
      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.intentId).toBe('pi_obs_1');
      expect(observation.status).toBe('authorized');
      expect(observation.rawStatus).toBe('requires_capture');
      expect(observation.amount).toBe(15000);
      expect(observation.currency).toBe('usd');
      expect(observation.capturable).toBe(true);
      expect(observation.expiresAt).toEqual(captureBeforeDate);
      expect(observation.clientSecretPresent).toBe(true);
      expect(observation.provenance.provider).toBe('STRIPE');
      expect(observation.provenance.source).toBe('AUTHORITATIVE_READ');
      expect(observation.provenance.attemptId).toBe('att_test_1');
      expect(observation.provenance.operationId).toBe('op_test_1');
      expect(observation.linkage).toEqual({
        observedStripeCustomerId: 'cus_test_123',
        observedBookingIntentId: 'bi_test_456',
        observedPaymentId: 'pay_test_789',
      });
    });

    it.each([
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '   '],
    ])(
      'guards against %s intentId without calling SDK, returning UNRESOLVED',
      async (_desc, invalidId) => {
        const control = createAuthoritativeControl();
        const observation = await adapter.observePaymentIntent(invalidId, control);

        expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
        expect(control.beforeInvoke).not.toHaveBeenCalled();
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.intentId).toBeNull();
        expect(observation.capturable).toBe(false);
        expect(observation.expiresAt).toBeNull();
        expect(observation.clientSecretPresent).toBe(false);
        expect(observation.linkage).toEqual({
          observedStripeCustomerId: null,
          observedBookingIntentId: null,
          observedPaymentId: null,
        });
      },
    );

    it('returns UNRESOLVED when retrieved payment intent ID does not match target intentId', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_different_id',
          status: 'requires_capture',
          amount: 10000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_target_id',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
    });

    it('returns UNRESOLVED when amount_capturable is 0 or negative for requires_capture status', async () => {
      const futureExpiry = new Date(Date.now() + 86400000);
      stripeService.extractAuthorizationExpiry.mockReturnValue(futureExpiry);
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_zero_cap',
          status: 'requires_capture',
          amount: 10000,
          amount_capturable: 0,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_zero_cap',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.capturable).toBe(false);
    });

    it('returns UNRESOLVED and capturable: false when authorization expiry is in the past', async () => {
      const pastExpiry = new Date(Date.now() - 3600000);
      stripeService.extractAuthorizationExpiry.mockReturnValue(pastExpiry);
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_expired',
          status: 'requires_capture',
          amount: 10000,
          amount_capturable: 10000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_expired',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.capturable).toBe(false);
    });

    it('returns UNRESOLVED and capturable: false when authorization expiry is null for requires_capture status', async () => {
      stripeService.extractAuthorizationExpiry.mockReturnValue(null);
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_no_exp',
          status: 'requires_capture',
          amount: 10000,
          amount_capturable: 10000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_no_exp',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.capturable).toBe(false);
    });

    it('returns UNRESOLVED without throwing when retrievePaymentIntent throws network/api error', async () => {
      stripeService.retrievePaymentIntent.mockRejectedValue(new Error('Stripe API timeout'));
      const control = createAuthoritativeControl();

      const observation = await adapter.observePaymentIntent('pi_timeout', control);

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.intentId).toBe('pi_timeout');
      expect(observation.capturable).toBe(false);
      expect(observation.expiresAt).toBeNull();
      expect(observation.errorMessage).toBe('Stripe API timeout');
      expect(observation.linkage).toEqual({
        observedStripeCustomerId: null,
        observedBookingIntentId: null,
        observedPaymentId: null,
      });
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    const nonfinalStatuses: Stripe.PaymentIntent.Status[] = [
      'processing',
      'requires_action',
      'requires_confirmation',
      'requires_payment_method',
    ];

    it.each(nonfinalStatuses)('returns NONFINAL when intent status is "%s"', async (status) => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_nonfinal',
          status,
          amount: 5000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_nonfinal',
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('NONFINAL');
      expect(observation.capturable).toBe(false);
    });

    it('returns DEFINITIVE_FAILURE when intent status is "canceled"', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_canceled',
          status: 'canceled',
          amount: 5000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_canceled',
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('DEFINITIVE_FAILURE');
      expect(observation.capturable).toBe(false);
    });

    it('returns UNRESOLVED when amount or currency is invalid or missing', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_ambiguous',
          status: 'requires_capture',
          amount: 0,
          currency: '',
        }),
      );

      const observation = await adapter.observePaymentIntent(
        'pi_ambiguous',
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('UNRESOLVED');
    });

    it('releases permit and rethrows when control.beforeInvoke throws', async () => {
      const control = createAuthoritativeControl(async () => {
        throw new Error('Lease expired before observePaymentIntent');
      });

      await expect(adapter.observePaymentIntent('pi_lease_err', control)).rejects.toThrow(
        'Lease expired before observePaymentIntent',
      );
      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });
});
