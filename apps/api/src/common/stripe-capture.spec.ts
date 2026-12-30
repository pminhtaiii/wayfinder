import Stripe from 'stripe';
import { StripeService } from './stripe.service';
import { StripePaymentAdapter } from './stripe-payment.adapter';
import {
  buildMockPaymentIntent,
  buildMockCharge,
  createAuthoritativeControl,
} from './stripe-test-fixtures';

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

  describe('Authoritative observeCapture', () => {
    it('observes succeeded payment intent and returns CONFIRMED capture with raw linkage', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_cap_obs_1',
          status: 'succeeded',
          amount: 12000,
          amount_received: 12000,
          currency: 'usd',
          customer: 'cus_cap_1',
          metadata: {
            bookingIntentId: 'bi_cap_1',
            paymentId: 'pay_cap_1',
          },
        }),
      );

      const control = createAuthoritativeControl();
      const observation = await adapter.observeCapture('pi_cap_obs_1', 'cap_key_1', control);

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.succeeded).toBe(true);
      expect(observation.capturedAmount).toBe(12000);
      expect(observation.currency).toBe('usd');
      expect(observation.linkage).toEqual({
        observedStripeCustomerId: 'cus_cap_1',
        observedBookingIntentId: 'bi_cap_1',
        observedPaymentId: 'pay_cap_1',
      });
    });

    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
    ])(
      'guards against %s intentId without calling SDK, returning UNRESOLVED',
      async (_desc, invalidId) => {
        const control = createAuthoritativeControl();
        const observation = await adapter.observeCapture(invalidId, undefined, control);

        expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
      },
    );

    it('returns UNRESOLVED when retrieved payment intent ID does not match target intentId', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_wrong_id',
          status: 'succeeded',
          amount: 5000,
          amount_received: 5000,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observeCapture(
        'pi_target_id',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED when capture is partial (amount_received < amount)', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_part_cap',
          status: 'succeeded',
          amount: 10000,
          amount_received: 2500,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observeCapture(
        'pi_part_cap',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED when amount_received is missing, zero, or non-finite', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_bad_amt',
          status: 'succeeded',
          amount: 10000,
          amount_received: 0,
          currency: 'usd',
        }),
      );

      const observation = await adapter.observeCapture(
        'pi_bad_amt',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('omits capture completion time when only charge creation time is known', async () => {
      const chargeCreatedSeconds = 1700500000;
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_ts_cap',
          status: 'succeeded',
          amount: 5000,
          amount_received: 5000,
          currency: 'usd',
          created: 1700000000,
          latest_charge: buildMockCharge({
            id: 'ch_cap_1',
            created: chargeCreatedSeconds,
          }),
        }),
      );

      const observation = await adapter.observeCapture(
        'pi_ts_cap',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.capturedAmount).toBe(5000);
      expect(observation.capturedAt).toBeUndefined();
    });

    const nonCapturedStatuses = [
      ['requires_capture', 'UNRESOLVED'],
      ['canceled', 'DEFINITIVE_FAILURE'],
    ] as const;

    it.each(nonCapturedStatuses)(
      'classifies current capture intent status "%s" as %s',
      async (status: Stripe.PaymentIntent.Status, expectedOutcome: string): Promise<void> => {
        stripeService.retrievePaymentIntent.mockResolvedValue(
          buildMockPaymentIntent({
            id: 'pi_not_captured',
            status,
          }),
        );

        const observation = await adapter.observeCapture(
          'pi_not_captured',
          undefined,
          createAuthoritativeControl(),
        );

        expect(observation.outcome).toBe(expectedOutcome);
        expect(observation.succeeded).toBe(false);
      },
    );

    it('returns NONFINAL when intent status is "processing"', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_proc',
          status: 'processing',
        }),
      );

      const observation = await adapter.observeCapture(
        'pi_proc',
        undefined,
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('NONFINAL');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED without throwing when retrievePaymentIntent throws', async () => {
      stripeService.retrievePaymentIntent.mockRejectedValue(new Error('Connection failed'));

      const observation = await adapter.observeCapture(
        'pi_fail_cap',
        undefined,
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
      expect(observation.errorMessage).toBe('Connection failed');
    });
  });
});
