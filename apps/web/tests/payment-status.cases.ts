import assert from 'node:assert/strict';
import type { PaymentActionFixture } from './payment-actions.unit';
export function statusCases({
  it,
  mock,
  session,
  testRequire,
  resolveModulePath,
  getPaymentStatusAction,
}: PaymentActionFixture): void {
  it('returns UNAUTHENTICATED when session is missing', async () => {
    session.current = null;
    const result = await getPaymentStatusAction('pay_status_123');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'UNAUTHENTICATED');
      assert.equal(result.retryable, false);
    }
  });

  it('returns INVALID_COMMAND when paymentId is missing or empty', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const result = await getPaymentStatusAction('   ');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'INVALID_COMMAND');
      assert.equal(result.retryable, false);
    }
  });

  it('successfully retrieves payment status with bearer authorization and returns validated outcome', async () => {
    session.current = {
      accessToken: 'user_jwt_secret_token_123',
    };

    let capturedUrl = '';
    let capturedMethod = '';
    const capturedHeaders: Record<string, string> = {};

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

        const upstreamPayload = {
          paymentId: 'pay_queried_555',
          status: 'PENDING',
          amount: 54321,
          currency: 'USD',
          bookingIntentStatus: 'AWAITING_PAYMENT',
          attemptNumber: 1,
          unverifiedServerField: 'must_be_stripped',
        };

        return new Response(JSON.stringify(upstreamPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const result = await getPaymentStatusAction('pay_queried_555');

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.paymentId, 'pay_queried_555');
      assert.equal(result.data.status, 'PENDING');
      assert.equal(result.data.amount, 54321);
      assert.equal(result.data.currency, 'USD');
      assert.equal(result.data.bookingIntentStatus, 'AWAITING_PAYMENT');
      assert.equal(result.data.attemptNumber, 1);

      assert.equal('unverifiedServerField' in result.data, false);
      assert.equal('accessToken' in result.data, false);
    }

    assert.ok(capturedUrl.endsWith('/api/bookings/payment/pay_queried_555/status'));
    assert.equal(capturedMethod, 'GET');
    assert.equal(capturedHeaders['authorization'], 'Bearer user_jwt_secret_token_123');
  });

  it('maps upstream HTTP 404, 403, and 500 error responses correctly for getPaymentStatusAction', async () => {
    session.current = { accessToken: 'valid_jwt_token' };

    // Case 404: Not Found
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Payment not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res404 = await getPaymentStatusAction('pay_nonexistent');
    assert.equal(res404.ok, false);
    if (!res404.ok) {
      assert.equal(res404.reason, 'NOT_FOUND');
    }

    // Case 403: Forbidden
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res403 = await getPaymentStatusAction('pay_other_user');
    assert.equal(res403.ok, false);
    if (!res403.ok) {
      assert.equal(res403.reason, 'FORBIDDEN');
    }

    // Case 500: Upstream Unavailable
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: 'Server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res500 = await getPaymentStatusAction('pay_server_error');
    assert.equal(res500.ok, false);
    if (!res500.ok) {
      assert.equal(res500.reason, 'UPSTREAM_UNAVAILABLE');
    }
  });

  it('recognizes RESERVED status and ensures module exports only async functions compliant with Next server action runtime validator', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const requestedId = 'pay_reserved_status_456';

    // 1. Backend returns RESERVED status
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: requestedId,
            status: 'RESERVED',
            amount: 15000,
            currency: 'USD',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );

    const resReservedStatus = await getPaymentStatusAction(requestedId);
    assert.equal(resReservedStatus.ok, true);
    if (resReservedStatus.ok) {
      assert.equal(resReservedStatus.data.status, 'RESERVED');
      assert.equal(resReservedStatus.data.paymentId, requestedId);
      assert.equal(resReservedStatus.data.amount, 15000);
    }

    // 2. Next.js server actions validation: module must NOT export arrays/objects at runtime
    const actionsModule = await import('../app/checkout/[intentId]/payment/actions');
    const actionValidatePath = resolveModulePath(
      'next/dist/build/webpack/loaders/next-flight-loader/action-validate.js',
    );
    const actionValidator = testRequire(actionValidatePath);

    // Verify that RECOGNIZED_PAYMENT_STATUSES is NOT exported at runtime
    assert.equal('RECOGNIZED_PAYMENT_STATUSES' in actionsModule, false);

    // Verify all exported runtime values pass Next ensureServerEntryExports without throwing
    const exportedValues = Object.values(actionsModule);
    assert.doesNotThrow(() => {
      actionValidator.ensureServerEntryExports(exportedValues);
    });
  });

  it('fails closed on mismatched paymentId, malformed or missing amount, and unknown status, while accepting legitimate statuses', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const requestedId = 'pay_status_target_123';

    // 1. Reviewer probe case: mismatched paymentId and invalid amount string
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: 'different-payment',
            status: 'SUCCEEDED',
            amount: 'invalid',
            currency: 'usd',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resProbe = await getPaymentStatusAction(requestedId);
    assert.equal(resProbe.ok, false);

    // 2. Mismatched paymentId with otherwise valid payload
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: 'pay_other_999',
            status: 'SUCCEEDED',
            amount: 5000,
            currency: 'USD',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resMismatch = await getPaymentStatusAction(requestedId);
    assert.equal(resMismatch.ok, false);

    // 3. Malformed/missing amount (defaults must NOT be used)
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: requestedId,
            status: 'SUCCEEDED',
            currency: 'USD',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resMissingAmount = await getPaymentStatusAction(requestedId);
    assert.equal(resMissingAmount.ok, false);

    // 4. Unknown arbitrary status string
    globalThis.fetch = mock.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            paymentId: requestedId,
            status: 'ARBITRARY_UNVERIFIED_STATUS',
            amount: 5000,
            currency: 'USD',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const resUnknownStatus = await getPaymentStatusAction(requestedId);
    assert.equal(resUnknownStatus.ok, false);

    // 5. Legitimate recognized statuses: AUTHORIZED, CREATED, REFUND_PENDING, DISPUTED
    for (const validStatus of ['AUTHORIZED', 'CREATED', 'REFUND_PENDING', 'DISPUTED'] as const) {
      globalThis.fetch = mock.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({
              paymentId: requestedId,
              status: validStatus,
              amount: 12500,
              currency: 'USD',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );
      const resValid = await getPaymentStatusAction(requestedId);
      assert.equal(resValid.ok, true);
      if (resValid.ok) {
        assert.equal(resValid.data.status, validStatus);
        assert.equal(resValid.data.paymentId, requestedId);
        assert.equal(resValid.data.amount, 12500);
        assert.equal(resValid.data.currency, 'USD');
      }
    }
  });
}
