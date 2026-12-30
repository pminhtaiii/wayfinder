import * as http from 'node:http';
import { Test, TestingModule } from '@nestjs/testing';
import { StripeModule } from './stripe.module';
import {
  PAYMENT_GATEWAY_PORT,
  AuthoritativePaymentGatewayPort,
  CreatePaymentIntentInput,
} from '@/payment-fulfillment/ports';
import { createAuthoritativeControl } from './stripe-test-fixtures';

describe('StripePaymentAdapter', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('Authoritative Operations via Installed Stripe SDK & Controlled Loopback Transport', () => {
    let loopbackServer: http.Server;
    let loopbackPort: number;
    let loopbackModule: TestingModule;
    let loopbackAdapter: AuthoritativePaymentGatewayPort;
    let wirePayload: unknown;
    const wireIntent = {
      id: 'pi_adverse',
      object: 'payment_intent',
      status: 'requires_capture',
      amount: 1000,
      amount_capturable: 1000,
      amount_received: 0,
      currency: 'usd',
      customer: 'cus_adverse',
      metadata: { bookingIntentId: 'bi_adverse', paymentId: 'pay_adverse' },
    };
    const wireRefund = {
      id: 're_requested',
      object: 'refund',
      status: 'succeeded',
      amount: 1000,
      currency: 'usd',
      payment_intent: 'pi_adverse',
      charge: 'ch_adverse',
      created: 1700000000,
    };
    let receivedRequests: Array<{
      method: string;
      url: string;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>;

    beforeAll(async () => {
      receivedRequests = [];
      loopbackServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          receivedRequests.push({
            method: req.method ?? '',
            url: req.url ?? '',
            headers: req.headers,
            body,
          });

          const url = req.url ?? '';
          if (wirePayload !== undefined) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(wirePayload));
            return;
          }
          if (url.startsWith('/v1/payment_intents/pi_wire_capturable')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'pi_wire_capturable',
                object: 'payment_intent',
                status: 'requires_capture',
                amount: 8000,
                amount_capturable: 8000,
                currency: 'usd',
                client_secret: 'pi_wire_secret',
                customer: 'cus_wire_1',
                metadata: {
                  bookingIntentId: 'bi_wire_1',
                  paymentId: 'pay_wire_1',
                },
                latest_charge: {
                  id: 'ch_wire_1',
                  object: 'charge',
                  amount: 8000,
                  currency: 'usd',
                  created: 1700000000,
                  payment_method_details: {
                    card: {
                      capture_before: Math.floor(Date.now() / 1000) + 86400,
                    },
                  },
                },
              }),
            );
          } else if (url.startsWith('/v1/payment_intents/pi_wire_captured')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'pi_wire_captured',
                object: 'payment_intent',
                status: 'succeeded',
                amount: 8000,
                amount_received: 8000,
                currency: 'usd',
                latest_charge: {
                  id: 'ch_wire_captured',
                  created: 1700800000,
                },
              }),
            );
          } else if (url.startsWith('/v1/payment_intents/pi_wire_canceled')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'pi_wire_canceled',
                object: 'payment_intent',
                status: 'canceled',
                amount: 8000,
                currency: 'usd',
                canceled_at: 1700900000,
              }),
            );
          } else if (url.startsWith('/v1/refunds/re_wire_123')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 're_wire_123',
                object: 'refund',
                amount: 4000,
                currency: 'usd',
                status: 'succeeded',
                payment_intent: 'pi_wire_refund_target',
                created: 1700950000,
              }),
            );
          } else if (req.method === 'POST' && url.startsWith('/v1/payment_intents')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'pi_wire_created_1',
                object: 'payment_intent',
                status: 'requires_payment_method',
                client_secret: 'pi_wire_created_secret',
                amount: 7500,
                currency: 'usd',
                customer: 'cus_wire_new',
                metadata: {
                  bookingIntentId: 'bi_wire_new',
                  paymentId: 'pay_wire_new',
                },
              }),
            );
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Not found' } }));
          }
        });
      });

      await new Promise<void>((resolve) => {
        loopbackServer.listen(0, '127.0.0.1', () => {
          resolve();
        });
      });
      const addr = loopbackServer.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Loopback server address failed');
      }
      loopbackPort = addr.port;

      process.env.STRIPE_SECRET_KEY = 'sk_test_wire_adapter';
      process.env.STRIPE_API_URL = `http://127.0.0.1:${loopbackPort}`;

      loopbackModule = await Test.createTestingModule({ imports: [StripeModule] }).compile();
      loopbackAdapter = loopbackModule.get<AuthoritativePaymentGatewayPort>(PAYMENT_GATEWAY_PORT);
    });

    afterAll(async () => {
      await loopbackModule.close();
      await new Promise<void>((resolve, reject) => {
        loopbackServer.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    });

    beforeEach(() => {
      receivedRequests = [];
      wirePayload = undefined;
    });

    it('forwards idempotency-key and enforces beforeInvoke ordering over wire on createPaymentIntent', async () => {
      let beforeInvokeOrder = 0;
      let orderCounter = 0;

      const control = createAuthoritativeControl(async () => {
        orderCounter += 1;
        beforeInvokeOrder = orderCounter;
      });

      const input: CreatePaymentIntentInput = {
        bookingIntentId: 'bi_wire_new',
        paymentId: 'pay_wire_new',
        idempotencyKey: 'idemp_wire_123',
        amount: 7500,
        currency: 'usd',
        stripeCustomerId: 'cus_wire_new',
      };

      const outcome = await loopbackAdapter.createPaymentIntent(input, control);

      expect(beforeInvokeOrder).toBe(1);
      expect(receivedRequests.length).toBe(1);
      expect(receivedRequests[0].headers['idempotency-key']).toBe('idemp_wire_123');
      expect(outcome.outcome).toBe('CONFIRMED');
      expect(outcome.intentId).toBe('pi_wire_created_1');
    });

    it('does not authorize the full intent from a partial or invalid capturable balance over wire', async (): Promise<void> => {
      for (const amountCapturable of [1, 0, -1, 1.5, null, undefined, Number.MAX_VALUE]) {
        wirePayload = {
          ...wireIntent,
          amount_capturable: amountCapturable,
          latest_charge: {
            id: 'ch_adverse',
            payment_intent: 'pi_adverse',
            payment_method_details: {
              card: { capture_before: Math.floor(Date.now() / 1000) + 86400 },
            },
          },
        };
        const observation = await loopbackAdapter.observePaymentIntent('pi_adverse');
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.capturable).toBe(false);
        expect(observation.amount).toBe(1000);
      }
      expect(receivedRequests).toHaveLength(7);
    });

    it('checks expiry at provider evidence time after a blocked beforeInvoke over wire', async (): Promise<void> => {
      jest.useFakeTimers({
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      const initialTime = new Date('2030-01-01T00:00:00Z');
      jest.setSystemTime(initialTime);
      wirePayload = {
        ...wireIntent,
        latest_charge: {
          id: 'ch_adverse',
          payment_intent: 'pi_adverse',
          payment_method_details: { card: { capture_before: initialTime.getTime() / 1000 + 1 } },
        },
      };
      let admit: () => void = (): void => {
        throw new Error('Admission signal not initialized');
      };
      let unblock: () => void = (): void => {
        throw new Error('Gate not initialized');
      };
      const admitted = new Promise<void>(
        (resolve: (value: void | PromiseLike<void>) => void): void => {
          admit = resolve;
        },
      );
      const gate = new Promise<void>((resolve: (value: void | PromiseLike<void>) => void): void => {
        unblock = resolve;
      });
      const pending = loopbackAdapter.observePaymentIntent('pi_adverse', {
        beforeInvoke: async (): Promise<void> => {
          admit();
          await gate;
        },
      });
      await admitted;
      expect(receivedRequests).toHaveLength(0);
      const evidenceTime = new Date('2030-01-01T00:00:02Z');
      jest.setSystemTime(evidenceTime);
      unblock();
      const observation = await pending;
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.capturable).toBe(false);
      expect(observation.expiresAt).toEqual(new Date('2030-01-01T00:00:01Z'));
      expect(observation.observedAt).toEqual(evidenceTime);
      expect(observation.provenance.observedAt).toEqual(evidenceTime);
      expect(receivedRequests).toHaveLength(1);
    });

    it('requires actual matching refund identity, intent linkage and valid money over wire', async (): Promise<void> => {
      const corruptRefunds: unknown[] = [
        { ...wireRefund, id: 're_other' },
        { ...wireRefund, id: undefined },
        { ...wireRefund, id: '' },
        { ...wireRefund, id: 're_requested ' },
        { ...wireRefund, payment_intent: 'pi_other' },
        { ...wireRefund, payment_intent: null },
        ...[undefined, null, 0, -1, 1.5, Number.NaN, Infinity].map((amount: unknown): unknown => ({
          ...wireRefund,
          amount,
        })),
        ...[undefined, null, '', ' ', 'US', 'usd!'].map((currency: unknown): unknown => ({
          ...wireRefund,
          currency,
        })),
      ];
      for (const payload of corruptRefunds) {
        wirePayload = payload;
        const observation = await loopbackAdapter.observeRefund('pi_adverse', 're_requested');
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'id' in payload &&
          payload.id === undefined
        ) {
          expect(observation.refundId).toBeNull();
        }
        expect(observation.linkage).toEqual({
          observedStripeCustomerId: null,
          observedBookingIntentId: null,
          observedPaymentId: null,
        });
      }
      expect(receivedRequests).toHaveLength(corruptRefunds.length);
      expect(
        receivedRequests.every(
          (request: { url: string }): boolean => request.url === '/v1/refunds/re_requested',
        ),
      ).toBe(true);
    });

    it('leaves unmapped durable refund keys unavailable without guessing a Stripe resource lookup', async (): Promise<void> => {
      wirePayload = wireRefund;
      for (const refundKey of ['workflow-refund-operation-1', 'ch_adverse', '', ' ', 're_']) {
        const control = createAuthoritativeControl();
        const observation = await loopbackAdapter.observeRefund('pi_adverse', refundKey, control);
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
        expect(observation.refundId).toBeNull();
        expect(control.beforeInvoke).not.toHaveBeenCalled();
      }
      expect(receivedRequests).toHaveLength(0);
    });

    it('does not resolve a requested refund from historical, unrelated or incomplete discovery over wire', async (): Promise<void> => {
      const charge = { id: 'ch_adverse', payment_intent: 'pi_adverse' };
      const historicalRefund = { ...wireRefund, amount: 1 };
      const candidates = [
        { ...charge, refunds: { data: [wireRefund], has_more: false } },
        { ...charge, refunds: { data: [historicalRefund], has_more: false } },
        { ...charge, refunds: { data: [wireRefund], has_more: true } },
        {
          ...charge,
          payment_intent: 'pi_other',
          refunds: { data: [{ ...wireRefund, payment_intent: 'pi_other' }], has_more: true },
        },
        { ...charge, refunds: { data: [{ ...wireRefund, charge: 'ch_other' }], has_more: false } },
      ];
      for (const latestCharge of candidates) {
        wirePayload = { ...wireIntent, status: 'succeeded', latest_charge: latestCharge };
        const observation = await loopbackAdapter.observeRefund('pi_adverse');
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
        expect(observation.refundId).toBeUndefined();
        expect(observation.refundedAmount).toBeUndefined();
        expect(observation.linkage.observedPaymentId).toBe('pay_adverse');
      }
      expect(receivedRequests).toHaveLength(candidates.length);
    });

    it('keeps journaled capture and release unresolved while the intent still requires capture over wire', async (): Promise<void> => {
      wirePayload = wireIntent;
      for (const captureKey of [undefined, 'workflow-capture-operation-1']) {
        const observation = await loopbackAdapter.observeCapture('pi_adverse', captureKey);
        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.succeeded).toBe(false);
        expect(observation.rawStatus).toBe('requires_capture');
      }
      const release = await loopbackAdapter.observeRelease('pi_adverse');
      expect(release.outcome).toBe('UNRESOLVED');
      expect(release.voided).toBe(false);
      expect(receivedRequests).toHaveLength(3);
      for (const request of receivedRequests) {
        expect(request.method).toBe('GET');
        expect(request.url).toContain('/v1/payment_intents/pi_adverse?');
        expect(request.headers['idempotency-key']).toBeUndefined();
      }
    });

    it('extracts raw expiry from wire expansion on observePaymentIntent', async () => {
      const control = createAuthoritativeControl();
      const observation = await loopbackAdapter.observePaymentIntent('pi_wire_capturable', control);

      expect(receivedRequests.length).toBe(1);
      const decodedUrl = decodeURIComponent(receivedRequests[0].url);
      expect(decodedUrl).toContain('expand[0]=payment_method');
      expect(decodedUrl).toContain('expand[1]=latest_charge');
      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.capturable).toBe(true);
      expect(observation.expiresAt).toBeInstanceOf(Date);
    });

    it('omits capture completion time from charge creation time over wire', async () => {
      const control = createAuthoritativeControl();
      const observation = await loopbackAdapter.observeCapture(
        'pi_wire_captured',
        undefined,
        control,
      );

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.succeeded).toBe(true);
      expect(observation.capturedAmount).toBe(8000);
      expect(observation.currency).toBe('usd');
      expect(observation.capturedAt).toBeUndefined();
      expect(observation.observedAt.getTime()).toBeGreaterThan(1700800000 * 1000);
    });

    it('truthfully extracts releasedAt from wire on observeRelease', async (): Promise<void> => {
      const control = createAuthoritativeControl();
      const observation = await loopbackAdapter.observeRelease('pi_wire_canceled', control);

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.voided).toBe(true);
      expect(observation.releasedAt).toEqual(new Date(1700900000 * 1000));
      expect(Number.isFinite(observation.releasedAt?.getTime())).toBe(true);
    });

    it('omits invalid or overflowing canceled_at release chronology while preserving confirmed voided outcome over wire', async (): Promise<void> => {
      wirePayload = {
        ...wireIntent,
        status: 'canceled',
        canceled_at: Number.MAX_VALUE,
      };
      const control = createAuthoritativeControl();
      const observation = await loopbackAdapter.observeRelease('pi_adverse', control);

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.voided).toBe(true);
      expect(observation.rawStatus).toBe('canceled');
      expect(observation.releasedAt).toBeUndefined();
    });

    it('omits refund completion time from refund creation time while preserving actual resource facts over wire', async () => {
      const control = createAuthoritativeControl();
      const observation = await loopbackAdapter.observeRefund(
        'pi_wire_refund_target',
        're_wire_123',
        control,
      );

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.succeeded).toBe(true);
      expect(observation.refundId).toBe('re_wire_123');
      expect(observation.refundedAmount).toBe(4000);
      expect(observation.currency).toBe('usd');
      expect(observation.refundedAt).toBeUndefined();
      expect(observation.observedAt.getTime()).toBeGreaterThan(1700950000 * 1000);
    });

    it('makes zero transport calls over wire for invalid or empty IDs', async () => {
      const control = createAuthoritativeControl();

      await loopbackAdapter.observePaymentIntent('', control);
      await loopbackAdapter.observeCapture('', undefined, control);
      await loopbackAdapter.observeRelease('', control);
      await loopbackAdapter.observeRefund('', undefined, control);
      await loopbackAdapter.createPaymentIntent(
        {
          bookingIntentId: '',
          paymentId: '',
          idempotencyKey: '',
          amount: 0,
          currency: '',
        },
        control,
      );

      expect(receivedRequests.length).toBe(0);
    });
  });
});
