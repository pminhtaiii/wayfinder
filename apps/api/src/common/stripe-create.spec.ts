import { StripeService } from './stripe.service';
import { StripePaymentAdapter } from './stripe-payment.adapter';
import { CreatePaymentIntentInput } from '@/payment-fulfillment/ports';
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

  describe('Authoritative createPaymentIntent', () => {
    beforeEach(() => {
      stripeService.createPaymentIntent = jest.fn();
    });

    it('creates payment intent under semaphore & beforeInvoke, returning CONFIRMED with raw linkage', async () => {
      stripeService.createPaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_new_123',
          status: 'requires_payment_method',
          client_secret: 'pi_new_123_secret',
          amount: 9000,
          currency: 'usd',
          customer: 'cus_input_1',
          metadata: {
            bookingIntentId: 'bi_create_1',
            paymentId: 'pay_create_1',
          },
        }),
      );

      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_create_1',
        paymentId: 'pay_create_1',
        idempotencyKey: 'idemp_create_1',
        amount: 9000,
        currency: 'usd',
        stripeCustomerId: 'cus_input_1',
      };

      const control = createAuthoritativeControl();
      const outcome = await adapter.createPaymentIntent(input, control);

      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(stripeService.createPaymentIntent).toHaveBeenCalledWith(
        9000,
        'usd',
        'cus_input_1',
        {
          bookingIntentId: 'bi_create_1',
          paymentId: 'pay_create_1',
        },
        'idemp_create_1',
      );
      expect(outcome.outcome).toBe('CONFIRMED');
      expect(outcome.intentId).toBe('pi_new_123');
      expect(outcome.clientSecret).toBe('pi_new_123_secret');
      expect(outcome.linkage).toEqual({
        observedStripeCustomerId: 'cus_input_1',
        observedBookingIntentId: 'bi_create_1',
        observedPaymentId: 'pay_create_1',
      });
      expect(outcome.provenance.provider).toBe('STRIPE');
      expect(outcome.provenance.source).toBe('HTTP_RESPONSE');
    });

    it.each([
      ['empty bookingIntentId', '', 'pay_1', 'idemp_1', 5000, 'usd'],
      ['empty paymentId', 'bi_1', '', 'idemp_1', 5000, 'usd'],
      ['empty idempotencyKey', 'bi_1', 'pay_1', '', 5000, 'usd'],
      ['zero amount', 'bi_1', 'pay_1', 'idemp_1', 0, 'usd'],
      ['negative amount', 'bi_1', 'pay_1', 'idemp_1', -100, 'usd'],
      ['fractional amount', 'bi_1', 'pay_1', 'idemp_1', 10.5, 'usd'],
      ['NaN amount', 'bi_1', 'pay_1', 'idemp_1', Number.NaN, 'usd'],
      ['empty currency', 'bi_1', 'pay_1', 'idemp_1', 5000, ''],
      ['invalid currency length', 'bi_1', 'pay_1', 'idemp_1', 5000, 'us'],
      ['whitespace currency', 'bi_1', 'pay_1', 'idemp_1', 5000, '   '],
    ])(
      'guards against %s without calling SDK, returning DEFINITIVE_FAILURE',
      async (_desc, bi, pay, idemp, amt, cur) => {
        const input: CreatePaymentIntentInput = {
          bookingIntentId: bi,
          paymentId: pay,
          idempotencyKey: idemp,
          amount: amt,
          currency: cur,
        };

        const outcome = await adapter.createPaymentIntent(input, createAuthoritativeControl());

        expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
        expect(outcome.outcome).toBe('DEFINITIVE_FAILURE');
        expect(outcome.intentId).toBeNull();
        expect(outcome.clientSecret).toBeNull();
        expect(outcome.linkage).toEqual({
          observedStripeCustomerId: null,
          observedBookingIntentId: null,
          observedPaymentId: null,
        });
      },
    );

    it('returns UNRESOLVED when returned intent has mismatched amount, currency, or contradictory linkage', async () => {
      stripeService.createPaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_contra',
          status: 'requires_payment_method',
          amount: 5000,
          currency: 'usd',
          metadata: {
            bookingIntentId: 'bi_WRONG',
            paymentId: 'pay_WRONG',
          },
        }),
      );

      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_expected',
        paymentId: 'pay_expected',
        idempotencyKey: 'idemp_contra',
        amount: 5000,
        currency: 'usd',
      };

      const outcome = await adapter.createPaymentIntent(input, createAuthoritativeControl());
      expect(outcome.outcome).toBe('UNRESOLVED');
    });

    it('returns DEFINITIVE_FAILURE for structured StripeCardError and UNRESOLVED for misleading error message', async () => {
      const structuredCardError = Object.assign(new Error('Card declined'), {
        type: 'StripeCardError',
        code: 'card_declined',
      });
      stripeService.createPaymentIntent.mockRejectedValueOnce(structuredCardError);

      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_card_err',
        paymentId: 'pay_card_err',
        idempotencyKey: 'idemp_card_err',
        amount: 5000,
        currency: 'usd',
      };

      const cardOutcome = await adapter.createPaymentIntent(input, createAuthoritativeControl());
      expect(cardOutcome.outcome).toBe('DEFINITIVE_FAILURE');

      const misleadingNetError = new Error('Connection failed: card_declined mentioned in logs');
      stripeService.createPaymentIntent.mockRejectedValueOnce(misleadingNetError);
      const netOutcome = await adapter.createPaymentIntent(input, createAuthoritativeControl());
      expect(netOutcome.outcome).toBe('UNRESOLVED');
    });

    it('returns raw observed linkage facts without substituting input values on error', async () => {
      stripeService.createPaymentIntent.mockRejectedValue(new Error('Network drop'));

      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_raw_test',
        paymentId: 'pay_raw_test',
        idempotencyKey: 'idemp_raw_test',
        amount: 5000,
        currency: 'usd',
        stripeCustomerId: 'cus_input_raw',
      };

      const outcome = await adapter.createPaymentIntent(input, createAuthoritativeControl());
      expect(outcome.linkage).toEqual({
        observedStripeCustomerId: null,
        observedBookingIntentId: null,
        observedPaymentId: null,
      });
    });

    it('releases permit and rethrows when control.beforeInvoke throws', async () => {
      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_loss',
        paymentId: 'pay_loss',
        idempotencyKey: 'idemp_loss',
        amount: 5000,
        currency: 'usd',
      };

      const control = createAuthoritativeControl(async () => {
        throw new Error('Fencing violation before createPaymentIntent');
      });

      await expect(adapter.createPaymentIntent(input, control)).rejects.toThrow(
        'Fencing violation before createPaymentIntent',
      );
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });
});
