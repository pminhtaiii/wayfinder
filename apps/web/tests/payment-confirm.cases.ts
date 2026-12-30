import assert from 'node:assert/strict';
import type { PaymentActionFixture } from './payment-actions.unit';
export function confirmCases({
  it,
  mock,
  session,
  confirmPaymentAction,
}: PaymentActionFixture): void {
  it('retains confirmation identity on retry and never confirms a processing booking', async () => {
    session.current = { accessToken: 'test-session' };
    const keys: (string | null)[] = [];
    globalThis.fetch = async (_url, init) => {
      keys.push(new Headers(init?.headers).get('Idempotency-Key'));
      return Response.json({
        status: 'CONFIRMED',
        bookingStatus: 'PROCESSING',
        bookingReference: 'ABCDEF',
        duffelOrderId: 'ord_one',
      });
    };
    const input = { bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721', paymentId: 'pay_1' };
    const first = await confirmPaymentAction(input);
    const retry = await confirmPaymentAction(input);
    assert.ok(keys[0] && keys[0] === keys[1]);
    assert.ok(first.ok && first.data.status === 'PENDING');
    assert.deepEqual(first, retry);
  });
  it('preserves matching payment IDs and caller-scoped legacy responses without an ID', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';
    for (const identity of [{ paymentId }, {}]) {
      for (const reply of [
        {
          httpStatus: 200,
          body: { status: 'CONFIRMED', bookingReference: 'ABCDEF', duffelOrderId: 'ord_one' },
          expectedStatus: 'CONFIRMED',
        },
        {
          httpStatus: 200,
          body: { success: true, bookingReference: 'ABCDEF', duffelOrderId: 'ord_one' },
          expectedStatus: 'SUCCEEDED',
        },
        {
          httpStatus: 502,
          body: { success: false, bookingStatus: 'CANCELLED' },
          expectedStatus: 'FAILED',
        },
        {
          httpStatus: 502,
          body: { success: false, bookingStatus: 'PROCESSING' },
          expectedStatus: 'PENDING',
        },
      ]) {
        globalThis.fetch = mock.fn(async (): Promise<Response> => {
          return new Response(JSON.stringify({ ...reply.body, ...identity }), {
            status: reply.httpStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        });
        const result = await confirmPaymentAction({
          bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
          paymentId,
        });
        assert.equal(result.ok, true);
        if (result.ok) {
          assert.equal(result.data.status, reply.expectedStatus);
          assert.equal(result.data.paymentId, paymentId);
        }
      }
    }
  });

  it('fails closed on every supplied malformed payment ID in successful and HTTP error responses', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';
    for (const suppliedId of [123, {}, null, '', '   ']) {
      for (const httpStatus of [200, 502, 400, 401, 403, 404, 422]) {
        globalThis.fetch = mock.fn(async (): Promise<Response> => {
          return new Response(
            JSON.stringify({
              paymentId: suppliedId,
              status: 'CONFIRMED',
              bookingReference: 'ABCDEF',
              duffelOrderId: 'ord_one',
              success: false,
              bookingStatus: 'CANCELLED',
            }),
            { status: httpStatus, headers: { 'Content-Type': 'application/json' } },
          );
        });
        const result = await confirmPaymentAction({
          bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
          paymentId,
        });
        assert.equal(
          result.ok,
          false,
          `supplied ID ${JSON.stringify(suppliedId)}, HTTP ${httpStatus}`,
        );
        if (!result.ok) {
          assert.equal(result.reason, 'UPSTREAM_UNAVAILABLE');
          assert.equal(result.retryable, true);
        }
      }
    }
  });

  it('fails closed when an HTTP error supplies another payment ID before projecting final or pending status', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';
    for (const bookingStatus of ['CANCELLED', 'PROCESSING']) {
      globalThis.fetch = mock.fn(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({ paymentId: 'different', success: false, bookingStatus }),
          { status: 502, headers: { 'Content-Type': 'application/json' } },
        );
      });
      const result = await confirmPaymentAction({
        bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
        paymentId,
      });
      assert.deepEqual(result, {
        ok: false,
        reason: 'UPSTREAM_UNAVAILABLE',
        message: 'Invalid confirmation payload received from upstream service.',
        retryable: true,
      });
    }
  });

  it('returns UNAUTHENTICATED when session is missing', async () => {
    session.current = null;
    const result = await confirmPaymentAction({
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: 'pay_123',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'UNAUTHENTICATED');
      assert.equal(result.retryable, false);
    }
  });

  it('returns INVALID_COMMAND when bookingId or paymentId is missing or empty or invalid UUID', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    const resMissingBooking = await confirmPaymentAction({
      bookingId: '   ',
      paymentId: 'pay_123',
    });
    assert.equal(resMissingBooking.ok, false);
    if (!resMissingBooking.ok) {
      assert.equal(resMissingBooking.reason, 'INVALID_COMMAND');
    }

    const resInvalidUuid = await confirmPaymentAction({
      bookingId: 'not-a-valid-uuid',
      paymentId: 'pay_123',
    });
    assert.equal(resInvalidUuid.ok, false);
    if (!resInvalidUuid.ok) {
      assert.equal(resInvalidUuid.reason, 'INVALID_COMMAND');
    }

    const resMissingPayment = await confirmPaymentAction({
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: '',
    });
    assert.equal(resMissingPayment.ok, false);
    if (!resMissingPayment.ok) {
      assert.equal(resMissingPayment.reason, 'INVALID_COMMAND');
    }
  });

  it('successfully confirms payment, returning SUCCEEDED status and booking reference', async () => {
    session.current = {
      accessToken: 'user_jwt_secret_token_123',
    };

    let capturedUrl = '';
    let capturedMethod = '';
    const capturedHeaders: Record<string, string> = {};
    let capturedBody: unknown = null;

    globalThis.fetch = mock.fn(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedMethod = init?.method ?? 'GET';
        if (init?.headers) {
          const h = new Headers(init.headers);
          h.forEach((val, key) => {
            capturedHeaders[key] = val;
          });
        }
        if (typeof init?.body === 'string') {
          try {
            capturedBody = JSON.parse(init.body);
          } catch {
            capturedBody = init.body;
          }
        }

        const upstreamPayload = {
          success: true,
          status: 'SUCCEEDED',
          paymentId: 'pay_confirmed_789',
          bookingReference: 'DUFFEL-PNR-ABC',
          duffelOrderId: 'ord_duffel_111',
          internalTransportPayload: 'must_not_leak',
        };

        return new Response(JSON.stringify(upstreamPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const result = await confirmPaymentAction({
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: 'pay_confirmed_789',
      idempotencyKey: 'confirm-idem-key-002',
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.status, 'SUCCEEDED');
      assert.equal(result.data.paymentId, 'pay_confirmed_789');
      assert.equal(result.data.bookingReference, 'DUFFEL-PNR-ABC');
      assert.equal(result.data.duffelOrderId, 'ord_duffel_111');

      assert.equal('internalTransportPayload' in result.data, false);
      assert.equal('accessToken' in result.data, false);
    }

    assert.ok(capturedUrl.endsWith('/api/bookings/payment/confirm'));
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedHeaders['authorization'], 'Bearer user_jwt_secret_token_123');
    assert.equal(capturedHeaders['idempotency-key'], 'confirm-idem-key-002');
    assert.deepEqual(capturedBody, {
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: 'pay_confirmed_789',
    });
  });

  it('returns truthful PENDING outcome when upstream returns HTTP 202 Accepted', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'PENDING',
          message: 'Booking is being confirmed. Please poll status.',
          pollUrl: '/api/bookings/payment/pay_pending_999/status',
        }),
        {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const result = await confirmPaymentAction({
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: 'pay_pending_999',
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.status, 'PENDING');
      assert.equal(result.data.paymentId, 'pay_pending_999');
      assert.ok(result.data.message?.includes('poll status'));
    }
  });

  it('asserts truthful PENDING after transport timeout or uncertain network response during confirmation', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      const error = new Error('Gateway Timeout');
      error.name = 'TimeoutError';
      throw error;
    });

    const result = await confirmPaymentAction({
      bookingId: '26aaee91-cd85-4c22-80dc-cb16ec265721',
      paymentId: 'pay_timeout_888',
    });

    // Truthful pending: network uncertainty or timeout must not report definitive failure
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.status, 'PENDING');
      assert.equal(result.data.paymentId, 'pay_timeout_888');
      assert.ok(result.data.message !== undefined && result.data.message.length > 0);
    }
  });

  it('returns truthful PENDING for unresolved capture HTTP 502 with PROCESSING and explicit PENDING with success:false, avoiding false failure or hold-release claims', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingId = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    // 1. Real saga HTTP 502 with bookingStatus: 'PROCESSING'
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Stripe capture outcome is unknown. Retry payment confirmation.',
          bookingStatus: 'PROCESSING',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resUnknownCapture = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resUnknownCapture.ok, true);
    if (resUnknownCapture.ok) {
      assert.equal(resUnknownCapture.data.status, 'PENDING');
      assert.equal(resUnknownCapture.data.paymentId, paymentId);
      assert.equal(resUnknownCapture.data.message?.includes('holds have been released'), false);
    }

    // 2. Explicit status: 'PENDING' with success: false
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'PENDING',
          success: false,
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resExplicitPending = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resExplicitPending.ok, true);
    if (resExplicitPending.ok) {
      assert.equal(resExplicitPending.data.status, 'PENDING');
      assert.equal(resExplicitPending.data.paymentId, paymentId);
      assert.equal(resExplicitPending.data.message?.includes('holds have been released'), false);
    }
  });
}
