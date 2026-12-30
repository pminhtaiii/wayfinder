import { StripeService } from './stripe.service';
import { StripePaymentAdapter } from './stripe-payment.adapter';
import {
  buildMockPaymentIntent,
  buildMockRefund,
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

  describe('Authoritative observeRefund', () => {
    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
    ])(
      'guards against %s intentId without calling SDK, returning UNRESOLVED',
      async (_desc, invalidId) => {
        const observation = await adapter.observeRefund(
          invalidId,
          undefined,
          createAuthoritativeControl(),
        );

        expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
      },
    );

    it('consumes retrieveRefund when refundKey is supplied and returns CONFIRMED with actual re_* refundId', async () => {
      stripeService.retrieveRefund = jest.fn().mockResolvedValue(
        buildMockRefund({
          id: 're_authoritative_1',
          status: 'succeeded',
          amount: 4500,
          currency: 'usd',
          payment_intent: 'pi_ref_target',
          created: 1700700000,
        }),
      );

      const control = createAuthoritativeControl();
      const observation = await adapter.observeRefund(
        'pi_ref_target',
        're_authoritative_1',
        control,
      );

      expect(stripeService.retrieveRefund).toHaveBeenCalledWith('re_authoritative_1');
      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.succeeded).toBe(true);
      expect(observation.refundId).toBe('re_authoritative_1');
      expect(observation.refundedAmount).toBe(4500);
      expect(observation.refundedAt).toBeUndefined();
    });

    it('returns UNRESOLVED when retrieved refund belongs to a different payment_intent', async () => {
      stripeService.retrieveRefund = jest.fn().mockResolvedValue(
        buildMockRefund({
          id: 're_other_1',
          status: 'succeeded',
          amount: 4500,
          currency: 'usd',
          payment_intent: 'pi_other_intent',
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_my_target',
        're_other_1',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('returns DEFINITIVE_FAILURE when retrieveRefund status is failed or canceled', async () => {
      stripeService.retrieveRefund = jest.fn().mockResolvedValue(
        buildMockRefund({
          id: 're_fail_1',
          status: 'failed',
          payment_intent: 'pi_fail_ref',
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_fail_ref',
        're_fail_1',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('DEFINITIVE_FAILURE');
      expect(observation.succeeded).toBe(false);
    });

    it('returns NONFINAL when retrieveRefund status is pending or requires_action', async () => {
      stripeService.retrieveRefund = jest.fn().mockResolvedValue(
        buildMockRefund({
          id: 're_pend_1',
          status: 'pending',
          payment_intent: 'pi_pend_ref',
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_pend_ref',
        're_pend_1',
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('NONFINAL');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED when latest_charge has multiple refunds and no refundKey is provided', async () => {
      const mockCharge = buildMockCharge({ id: 'ch_multi' });
      mockCharge.refunds = {
        object: 'list',
        data: [
          buildMockRefund({ id: 're_1', amount: 1000 }),
          buildMockRefund({ id: 're_2', amount: 2000 }),
        ],
        has_more: false,
        url: '/v1/charges/ch_multi/refunds',
      };
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_multi_ref',
          status: 'succeeded',
          latest_charge: mockCharge,
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_multi_ref',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED when latest_charge is unexpanded (string ID) or has zero refunds', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_unexpanded_ref',
          status: 'succeeded',
          latest_charge: 'ch_unexpanded_id',
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_unexpanded_ref',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('does not identify a requested refund from an unrelated single historical charge refund', async () => {
      const mockCharge = buildMockCharge({ id: 'ch_single' });
      mockCharge.refunds = {
        object: 'list',
        data: [buildMockRefund({ id: 're_charge_ref_1', amount: 5000, status: 'succeeded' })],
        has_more: false,
        url: '/v1/charges/ch_single/refunds',
      };
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_single_ref',
          status: 'succeeded',
          latest_charge: mockCharge,
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_single_ref',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
      expect(observation.refundId).toBeUndefined();
    });

    it('returns UNRESOLVED when retrieved payment intent ID does not match target intentId', async () => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_wrong_ref_id',
          status: 'succeeded',
        }),
      );

      const observation = await adapter.observeRefund(
        'pi_target_ref_id',
        undefined,
        createAuthoritativeControl(),
      );
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });

    it('returns UNRESOLVED without throwing when retrievePaymentIntent throws', async () => {
      stripeService.retrievePaymentIntent.mockRejectedValue(new Error('Stripe 503 error'));

      const observation = await adapter.observeRefund(
        'pi_fail_ref',
        undefined,
        createAuthoritativeControl(),
      );

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.succeeded).toBe(false);
    });
  });
});
