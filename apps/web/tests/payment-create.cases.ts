import assert from 'node:assert/strict';
import type { PaymentActionFixture } from './payment-actions.unit';
export function createCases({
  it,
  mock,
  session,
  createPaymentAction,
  confirmPaymentAction,
}: PaymentActionFixture): void {
  it('rejects unpaired ancillary selections before dispatch and never releases a secret for an unknown status', async () => {
    session.current = { accessToken: 'test-session' };
    const request = mock.fn(async () =>
      Response.json({ paymentId: 'pay_1', status: 'UNKNOWN', clientSecret: 'private' }),
    );
    globalThis.fetch = request;
    const input = { bookingIntentId: 'intent_1', idempotencyKey: 'attempt-1' };
    const invalid = await createPaymentAction({ ...input, ancillarySelectionVersion: 1 });
    assert.equal(invalid.ok, false);
    assert.equal(request.mock.callCount(), 0);
    const result = await createPaymentAction(input);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes('private'), false);
  });
  it('returns UNAUTHENTICATED when session is missing', async () => {
    session.current = null;
    const result = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: 'idemp_key_auth_001',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'UNAUTHENTICATED');
      assert.equal(result.retryable, false);
    }
  });

  it('returns INVALID_COMMAND when bookingIntentId is missing or empty', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const result = await createPaymentAction({
      bookingIntentId: '   ',
      idempotencyKey: 'idemp_key_valid_123',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'INVALID_COMMAND');
      assert.equal(result.retryable, false);
    }
  });

  it('requires caller-owned stable idempotencyKey, rejecting missing or blank before fetch with zero dispatch, and preserving key across retries', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    let fetchCallCount = 0;
    const dispatchedHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = mock.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        fetchCallCount++;
        const headersRecord: Record<string, string> = {};
        if (init?.headers) {
          const h = new Headers(init.headers);
          h.forEach((val, key) => {
            headersRecord[key.toLowerCase()] = val;
          });
        }
        dispatchedHeaders.push(headersRecord);
        return new Response(
          JSON.stringify({
            paymentId: 'pay_123',
            clientSecret: 'secret_123',
            status: 'REQUIRES_PAYMENT_METHOD',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    // 1. Missing idempotencyKey rejects before fetch with zero network dispatch
    const resMissingUntyped = await Reflect.apply(createPaymentAction, undefined, [
      { bookingIntentId: 'intent_123' },
    ]);
    const resMissing =
      typeof resMissingUntyped === 'object' && resMissingUntyped !== null
        ? resMissingUntyped
        : { ok: false, reason: 'INVALID_COMMAND', retryable: false };
    assert.equal(Reflect.get(resMissing, 'ok'), false);
    assert.equal(Reflect.get(resMissing, 'reason'), 'INVALID_COMMAND');
    assert.equal(Reflect.get(resMissing, 'retryable'), false);
    assert.equal(fetchCallCount, 0, 'Zero fetch calls dispatched on missing idempotencyKey');

    // 2. Blank whitespace idempotencyKey rejects before fetch with zero network dispatch
    const resBlank = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: '   ',
    });
    assert.equal(resBlank.ok, false);
    if (!resBlank.ok) {
      assert.equal(resBlank.reason, 'INVALID_COMMAND');
      assert.equal(resBlank.retryable, false);
    }
    assert.equal(fetchCallCount, 0, 'Zero fetch calls dispatched on blank idempotencyKey');

    // 3. Retry with same caller-owned key sends exact same header even after lost response
    const stableKey = 'caller-stable-create-key-001';

    // First attempt: network failure / lost response
    globalThis.fetch = mock.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        fetchCallCount++;
        const headersRecord: Record<string, string> = {};
        if (init?.headers) {
          const h = new Headers(init.headers);
          h.forEach((val, key) => {
            headersRecord[key.toLowerCase()] = val;
          });
        }
        dispatchedHeaders.push(headersRecord);
        const err = new Error('Network dropped connection');
        err.name = 'TimeoutError';
        throw err;
      },
    );

    const resLost = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: stableKey,
    });
    assert.equal(resLost.ok, false);
    assert.equal(dispatchedHeaders.length, 1);
    assert.equal(dispatchedHeaders[0]['idempotency-key'], stableKey);

    // Second attempt (retry of lost response) with identical input: sends same caller-owned key
    globalThis.fetch = mock.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        fetchCallCount++;
        const headersRecord: Record<string, string> = {};
        if (init?.headers) {
          const h = new Headers(init.headers);
          h.forEach((val, key) => {
            headersRecord[key.toLowerCase()] = val;
          });
        }
        dispatchedHeaders.push(headersRecord);
        return new Response(
          JSON.stringify({
            paymentId: 'pay_retry_success',
            clientSecret: 'secret_retry_success',
            status: 'READY',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    const resRetry = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: stableKey,
    });
    assert.equal(resRetry.ok, true);
    assert.equal(dispatchedHeaders.length, 2);
    assert.equal(dispatchedHeaders[1]['idempotency-key'], stableKey);

    // 4. Distinct deliberate keys stay distinct
    const distinctKey = 'caller-second-distinct-key-002';
    const resDistinct = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: distinctKey,
    });
    assert.equal(resDistinct.ok, true);
    assert.equal(dispatchedHeaders.length, 3);
    assert.equal(dispatchedHeaders[2]['idempotency-key'], distinctKey);
  });

  it('successfully creates payment, sets authorization and idempotency headers, and returns safe secret payload without leaking token', async () => {
    session.current = {
      accessToken: 'user_jwt_secret_token_123',
      user: { id: 'usr_1', email: 'test@example.com' },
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
          paymentId: 'pay_created_456',
          clientSecret: 'pi_secret_stripe_elements_789',
          status: 'REQUIRES_PAYMENT_METHOD',
          internalTransportSecret: 'leaked_internal_secret_must_be_stripped',
        };

        return new Response(JSON.stringify(upstreamPayload), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const result = await createPaymentAction({
      bookingIntentId: 'intent_def_456',
      idempotencyKey: 'custom-idem-key-001',
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.status, 'READY');
      if (result.data.status === 'READY') {
        assert.equal(result.data.paymentId, 'pay_created_456');
        assert.equal(result.data.clientSecret, 'pi_secret_stripe_elements_789');
        assert.equal(result.data.paymentStatus, 'REQUIRES_PAYMENT_METHOD');

        // Zero-Client-Credential verification: ensure no JWT, backend URL, or unchecked keys leaked to client return
        const returnedKeys = Object.keys(result.data);
        assert.deepEqual(returnedKeys.sort(), [
          'clientSecret',
          'paymentId',
          'paymentStatus',
          'status',
        ]);
        assert.equal('accessToken' in result.data, false);
        assert.equal('internalTransportSecret' in result.data, false);
      }
    }

    // Assert upstream request contract
    assert.ok(capturedUrl.endsWith('/api/bookings/payment/create'));
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedHeaders['authorization'], 'Bearer user_jwt_secret_token_123');
    assert.equal(capturedHeaders['idempotency-key'], 'custom-idem-key-001');
    assert.deepEqual(capturedBody, {
      bookingIntentId: 'intent_def_456',
    });
  });

  it('returns discriminated PENDING outcome without fabricated secret for RESERVED or explicit PENDING backend responses, and preserves unresolved transport failure without inventing paymentId', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    // Case 1: Backend returns RESERVED without clientSecret (reservation semantics)
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: 'pay_reserved_101',
            status: 'RESERVED',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resReserved = await createPaymentAction({
      bookingIntentId: 'intent_res_101',
      idempotencyKey: 'idemp_key_res_101',
    });
    assert.equal(resReserved.ok, true);
    if (resReserved.ok) {
      assert.equal(resReserved.data.status, 'PENDING');
      assert.equal(resReserved.data.paymentId, 'pay_reserved_101');
      assert.equal(resReserved.data.paymentStatus, 'RESERVED');
      assert.equal('clientSecret' in resReserved.data, false);
    }

    // Case 2: Backend returns explicit PENDING
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: 'pay_pending_202',
            status: 'PENDING',
            clientSecret: null,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resPending = await createPaymentAction({
      bookingIntentId: 'intent_pen_202',
      idempotencyKey: 'idemp_key_pen_202',
    });
    assert.equal(resPending.ok, true);
    if (resPending.ok) {
      assert.equal(resPending.data.status, 'PENDING');
      assert.equal(resPending.data.paymentId, 'pay_pending_202');
      assert.equal(resPending.data.paymentStatus, 'PENDING');
      assert.equal('clientSecret' in resPending.data, false);
    }

    // Case 3: Network timeout / transport error on create preserves unresolved outcome without inventing paymentId
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      const error = new Error('Create network timeout');
      error.name = 'TimeoutError';
      throw error;
    });
    const resTimeout = await createPaymentAction({
      bookingIntentId: 'intent_timeout_303',
      idempotencyKey: 'caller-owned-key-xyz',
    });
    assert.equal(resTimeout.ok, false);
    if (!resTimeout.ok) {
      assert.equal(resTimeout.reason, 'UPSTREAM_UNAVAILABLE');
      assert.equal(resTimeout.retryable, true);
    }
  });

  it('safely handles PENDING create with empty string clientSecret and fails closed on malformed ready status with null or empty clientSecret', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingIntentId = 'intent_s3_test';
    const paymentId = 'pay_s3_test_123';

    // 1. Backend returns status: 'PENDING' with empty string clientSecret: '' (reviewer probe case)
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId,
            status: 'PENDING',
            clientSecret: '',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
    );

    const resEmptySecretPending = await createPaymentAction({
      bookingIntentId,
      idempotencyKey: 'idemp_key_empty_secret',
    });
    assert.equal(resEmptySecretPending.ok, true);
    if (resEmptySecretPending.ok) {
      assert.equal(resEmptySecretPending.data.status, 'PENDING');
      assert.equal(resEmptySecretPending.data.paymentId, paymentId);
      assert.equal(resEmptySecretPending.data.paymentStatus, 'PENDING');
      assert.equal('clientSecret' in resEmptySecretPending.data, false);
    }

    // 2. Malformed upstream ready response: status claims READY or REQUIRES_PAYMENT_METHOD but clientSecret is null or empty
    // Ready requires actual nonempty secret; null clientSecret on ready cannot magically mean resolved.
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId,
            status: 'READY',
            clientSecret: null,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
    );

    const resMalformedReady = await createPaymentAction({
      bookingIntentId,
      idempotencyKey: 'idemp_key_malformed_ready',
    });
    assert.equal(resMalformedReady.ok, false);
    if (!resMalformedReady.ok) {
      assert.equal(resMalformedReady.reason, 'UPSTREAM_UNAVAILABLE');
      assert.equal(resMalformedReady.retryable, true);
    }
  });

  it('maps upstream HTTP 404, 403, and 500 error responses correctly', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    // Case 404: Not Found
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Intent not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res404 = await createPaymentAction({
      bookingIntentId: 'intent_nonexistent',
      idempotencyKey: 'idemp_key_404',
    });
    assert.equal(res404.ok, false);
    if (!res404.ok) {
      assert.equal(res404.reason, 'NOT_FOUND');
      assert.equal(res404.retryable, false);
    }

    // Case 403: Forbidden
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res403 = await createPaymentAction({
      bookingIntentId: 'intent_other_user',
      idempotencyKey: 'idemp_key_403',
    });
    assert.equal(res403.ok, false);
    if (!res403.ok) {
      assert.equal(res403.reason, 'FORBIDDEN');
      assert.equal(res403.retryable, false);
    }

    // Case 500: Upstream Unavailable
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Database failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res500 = await createPaymentAction({
      bookingIntentId: 'intent_error',
      idempotencyKey: 'idemp_key_500',
    });
    assert.equal(res500.ok, false);
    if (!res500.ok) {
      assert.equal(res500.reason, 'UPSTREAM_UNAVAILABLE');
      assert.equal(res500.retryable, true);
    }
  });

  it('prevents leakage of upstream error markers in create and confirm, and uses safe customer messages', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const secretMarker = 'STRIPE_SECRET_KEY_LEAK_MARKER_999';

    // 1. Error marker in HTTP 400 during createPaymentAction
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: secretMarker }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const resCreate = await createPaymentAction({
      bookingIntentId: 'intent_123',
      idempotencyKey: 'idemp_key_marker_test',
    });
    assert.equal(resCreate.ok, false);
    if (!resCreate.ok) {
      assert.equal(resCreate.reason, 'INVALID_COMMAND');
      assert.equal(resCreate.message.includes(secretMarker), false);
    }

    // 2. Error marker in HTTP 400 during confirmPaymentAction
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: secretMarker }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const validBookingUuid = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const validPaymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    const resConfirm = await confirmPaymentAction({
      bookingId: validBookingUuid,
      paymentId: validPaymentId,
    });
    assert.equal(resConfirm.ok, false);
    if (!resConfirm.ok) {
      assert.equal(resConfirm.reason, 'INVALID_COMMAND');
      assert.equal(resConfirm.message.includes(secretMarker), false);
    }
  });
}
