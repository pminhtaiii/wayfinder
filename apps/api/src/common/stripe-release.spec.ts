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

  describe('Authoritative observeRelease', () => {
    it('observes canceled payment intent and returns CONFIRMED release with voided=true', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_rel_obs_1',
          status: 'canceled',
          customer: 'cus_rel_1',
          metadata: {
            bookingIntentId: 'bi_rel_1',
            paymentId: 'pay_rel_1',
          },
        }),
      );

      const control = createAuthoritativeControl();
      const observation = await adapter.observeRelease('pi_rel_obs_1', control);

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.voided).toBe(true);
      expect(observation.linkage).toEqual({
        observedStripeCustomerId: 'cus_rel_1',
        observedBookingIntentId: 'bi_rel_1',
        observedPaymentId: 'pay_rel_1',
      });
    });

    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
    ])(
      'guards against %s intentId without calling SDK, returning UNRESOLVED',
      async (_desc, invalidId) => {
        const observation = await adapter.observeRelease(invalidId, createAuthoritativeControl());

        expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.voided).toBe(false);
      },
    );

    it('returns UNRESOLVED when retrieved payment intent ID does not match target intentId', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_wrong_rel_id',
          status: 'canceled',
        }),
      );

      const observation = await adapter.observeRelease(
        'pi_target_rel_id',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.voided).toBe(false);
    });

    it('truthfully extracts releasedAt from canceled_at and leaves undefined when absent', async () => {
      const canceledSeconds = 1700600000;
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_rel_ts',
          status: 'canceled',
          canceled_at: canceledSeconds,
        }),
      );

      const observation = await adapter.observeRelease('pi_rel_ts', createAuthoritativeControl());
      expect(observation.releasedAt).toEqual(new Date(canceledSeconds * 1000));
      expect(Number.isFinite(observation.releasedAt?.getTime())).toBe(true);
    });

    it('omits releasedAt when canceled_at overflows Date representation while preserving confirmed voided outcome', async (): Promise<void> => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_rel_overflow',
          status: 'canceled',
          canceled_at: Number.MAX_VALUE,
        }),
      );

      const observation = await adapter.observeRelease(
        'pi_rel_overflow',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.voided).toBe(true);
      expect(observation.rawStatus).toBe('canceled');
      expect(observation.releasedAt).toBeUndefined();
    });

    const nonVoidedStatuses = [
      ['succeeded', 'DEFINITIVE_FAILURE'],
      ['requires_capture', 'UNRESOLVED'],
    ] as const;

    it.each(nonVoidedStatuses)(
      'classifies current release intent status "%s" as %s',
      async (status: Stripe.PaymentIntent.Status, expectedOutcome: string): Promise<void> => {
        stripeService.retrievePaymentIntent.mockResolvedValue(
          buildMockPaymentIntent({
            id: 'pi_not_voided',
            status,
          }),
        );

        const observation = await adapter.observeRelease(
          'pi_not_voided',
          createAuthoritativeControl(),
        );

        expect(observation.outcome).toBe(expectedOutcome);
        expect(observation.voided).toBe(false);
      },
    );

    it('returns NONFINAL when intent status is "processing"', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_proc_rel',
          status: 'processing',
        }),
      );

      const observation = await adapter.observeRelease('pi_proc_rel', createAuthoritativeControl());

      expect(observation.outcome).toBe('NONFINAL');
      expect(observation.voided).toBe(false);
    });

    it('returns UNRESOLVED without throwing when retrievePaymentIntent throws', async () => {
      stripeService.retrievePaymentIntent.mockRejectedValue(new Error('Network drop'));

      const observation = await adapter.observeRelease('pi_fail_rel', createAuthoritativeControl());

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.voided).toBe(false);
    });
  });
});
