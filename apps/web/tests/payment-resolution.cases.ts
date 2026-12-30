import assert from 'node:assert/strict';
import type { PaymentActionFixture } from './payment-actions.unit';
export function resolutionCases({
  it,
  mock,
  session,
  confirmPaymentAction,
}: PaymentActionFixture): void {
  it('maps legacy saga cancelled failure and explicit failure payloads to FAILED outcome without leaking upstream error', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingId = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    // 1. Legacy saga replay: { success: false, error: '...', bookingStatus: 'CANCELLED' }
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Duffel booking failed. Payment hold released. [secret_marker_123]',
          bookingStatus: 'CANCELLED',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resLegacy = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resLegacy.ok, true);
    if (resLegacy.ok) {
      assert.equal(resLegacy.data.status, 'FAILED');
      assert.equal(resLegacy.data.paymentId, paymentId);
      assert.equal(resLegacy.data.message?.includes('secret_marker_123'), false);
    }

    // 2. Explicit failure: { status: 'CANCELLED', paymentId }
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'CANCELLED',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resExplicit = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resExplicit.ok, true);
    if (resExplicit.ok) {
      assert.equal(resExplicit.data.status, 'FAILED');
      assert.equal(resExplicit.data.paymentId, paymentId);
    }
  });

  it('maps proven legacy saga failure body to neutral FAILED outcome while preserving unknown, PENDING precedence, and identity guards', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingId = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    // 1. Literal real HTTP 502 saga first-attempt booking failure:
    // payment-fulfillment.saga.ts lines 680-748:
    // { success: false, error: 'Duffel booking failed: ... Payment hold released.', bookingStatus: 'AWAITING_PAYMENT' }
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Duffel booking failed: Airline inventory exhausted. Payment hold released.',
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resSaga502 = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resSaga502.ok, true);
    if (resSaga502.ok) {
      assert.equal(resSaga502.data.status, 'FAILED');
      assert.equal(resSaga502.data.paymentId, paymentId);
      assert.equal(resSaga502.data.message, 'Payment confirmation failed.');
      assert.equal(resSaga502.data.message?.includes('Payment hold released'), false);
      assert.equal(resSaga502.data.message?.includes('Duffel booking failed'), false);
    }

    // 2. Real HTTP 502 passenger validation failure with code and AWAITING_PAYMENT:
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Passenger validation failed: Passport required. Payment hold released.',
          code: 'PASSENGER_VALIDATION_ERROR',
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resPassenger502 = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resPassenger502.ok, true);
    if (resPassenger502.ok) {
      assert.equal(resPassenger502.data.status, 'FAILED');
      assert.equal(resPassenger502.data.paymentId, paymentId);
      assert.equal(resPassenger502.data.message, 'Payment confirmation failed.');
    }

    // 3. AWAITING_PAYMENT alone is NOT failure evidence (missing success:false and nonempty error)
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resAwaitingAlone = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resAwaitingAlone.ok, false);
    if (!resAwaitingAlone.ok) {
      assert.equal(resAwaitingAlone.reason, 'UPSTREAM_UNAVAILABLE');
      assert.equal(resAwaitingAlone.retryable, true);
    }

    // 4. Malformed success or error fields do not project to FAILED
    for (const malformedBody of [
      { success: 'false', error: 'booking failed', bookingStatus: 'AWAITING_PAYMENT' },
      { success: false, error: '   ', bookingStatus: 'AWAITING_PAYMENT' },
      { success: false, error: 12345, bookingStatus: 'AWAITING_PAYMENT' },
      { success: false, bookingStatus: 'AWAITING_PAYMENT' },
    ]) {
      globalThis.fetch = mock.fn(async (): Promise<Response> => {
        return new Response(JSON.stringify(malformedBody), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const resMalformed = await confirmPaymentAction({ bookingId, paymentId });
      assert.equal(resMalformed.ok, false);
      if (!resMalformed.ok) {
        assert.equal(resMalformed.reason, 'UPSTREAM_UNAVAILABLE');
        assert.equal(resMalformed.retryable, true);
      }
    }

    // 5. Explicit unresolved/PENDING precedence over legacy failure body
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Temporary saga delay',
          bookingStatus: 'PENDING',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resPendingPrecedence = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resPendingPrecedence.ok, true);
    if (resPendingPrecedence.ok) {
      assert.equal(resPendingPrecedence.data.status, 'PENDING');
      assert.equal(resPendingPrecedence.data.paymentId, paymentId);
    }

    // 6. Contradictory outcome: status claims CONFIRMED but success:false & bookingStatus:AWAITING_PAYMENT
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'CONFIRMED',
          success: false,
          error: 'Contradictory status',
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resContradictory = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resContradictory.ok, false);
    if (!resContradictory.ok) {
      assert.equal(resContradictory.reason, 'UPSTREAM_UNAVAILABLE');
    }

    // 7. Identity guard takes precedence over legacy failure body on HTTP error
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          paymentId: 'different_payment_id_999',
          success: false,
          error: 'Duffel booking failed. Payment hold released.',
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resMismatchedId = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resMismatchedId.ok, false);
    if (!resMismatchedId.ok) {
      assert.equal(resMismatchedId.reason, 'UPSTREAM_UNAVAILABLE');
    }

    // 8. Legacy failure payload on HTTP 200 also safely projects to FAILED
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Booking failed on supplier side. Payment hold released.',
          bookingStatus: 'AWAITING_PAYMENT',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res200Legacy = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(res200Legacy.ok, true);
    if (res200Legacy.ok) {
      assert.equal(res200Legacy.data.status, 'FAILED');
      assert.equal(res200Legacy.data.paymentId, paymentId);
      assert.equal(res200Legacy.data.message, 'Payment confirmation failed.');
      assert.equal(res200Legacy.data.message?.includes('Payment hold released'), false);
    }
  });

  it('supports approved authoritative workflow variants (CONFIRMED, DEFINITIVE_FAILURE, COMPENSATED_FAILURE, REJECTED) with consistent discriminated results and safe messages', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingId = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    // 1. Authoritative CONFIRMED with validated supplier order
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'CONFIRMED',
          paymentId,
          bookingReference: 'ABCDEF',
          duffelOrderId: 'ord_confirmed_123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const resConfirmed = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resConfirmed.ok, true);
    if (resConfirmed.ok) {
      assert.equal(resConfirmed.data.status, 'CONFIRMED');
      assert.equal(resConfirmed.data.paymentId, paymentId);
      assert.equal(resConfirmed.data.bookingReference, 'ABCDEF');
      assert.equal(resConfirmed.data.duffelOrderId, 'ord_confirmed_123');
    }

    // 2. Authoritative COMPENSATED_FAILURE (verified completed compensation with safe hold-released message)
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'COMPENSATED_FAILURE',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const resCompensated = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resCompensated.ok, true);
    if (resCompensated.ok) {
      assert.equal(resCompensated.data.status, 'COMPENSATED_FAILURE');
      assert.equal(resCompensated.data.paymentId, paymentId);
      assert.ok(resCompensated.data.message?.includes('holds have been released'));
    }

    // 3. Authoritative DEFINITIVE_FAILURE (verified terminal failure with safe neutral message, NO hold-release claim)
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'DEFINITIVE_FAILURE',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const resDefinitive = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resDefinitive.ok, true);
    if (resDefinitive.ok) {
      assert.equal(resDefinitive.data.status, 'DEFINITIVE_FAILURE');
      assert.equal(resDefinitive.data.paymentId, paymentId);
      assert.equal(resDefinitive.data.message?.includes('holds have been released'), false);
    }

    // 4. Authoritative REJECTED (preflight or authorization rejected with safe neutral message, NO hold-release claim)
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'REJECTED',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const resRejected = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resRejected.ok, true);
    if (resRejected.ok) {
      assert.equal(resRejected.data.status, 'REJECTED');
      assert.equal(resRejected.data.paymentId, paymentId);
      assert.equal(resRejected.data.message?.includes('holds have been released'), false);
    }

    // 5. CONFIRMED lacking order evidence must fail closed
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'CONFIRMED',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const resIncompleteConfirmed = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resIncompleteConfirmed.ok, false);
    if (!resIncompleteConfirmed.ok) {
      assert.equal(resIncompleteConfirmed.reason, 'UPSTREAM_UNAVAILABLE');
    }
  });

  it('fails closed when confirmation returns incomplete success or unrecognized status without required order evidence', async () => {
    session.current = { accessToken: 'valid_jwt_token' };
    const bookingId = '26aaee91-cd85-4c22-80dc-cb16ec265721';
    const paymentId = 'a2183d69-bf15-4847-a089-33792587e5b2';

    // 1. Lone success: true without bookingReference or duffelOrderId
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          success: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resLoneBoolean = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resLoneBoolean.ok, false);
    if (!resLoneBoolean.ok) {
      assert.equal(resLoneBoolean.reason, 'UPSTREAM_UNAVAILABLE');
    }

    // 2. Unrecognized arbitrary status string
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'ARBITRARY_UNKNOWN_STATUS',
          paymentId,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resUnknown = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resUnknown.ok, false);
    if (!resUnknown.ok) {
      assert.equal(resUnknown.reason, 'UPSTREAM_UNAVAILABLE');
    }

    // 3. Mismatched returned paymentId
    globalThis.fetch = mock.fn(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: 'SUCCEEDED',
          paymentId: 'other-mismatched-payment-id',
          bookingReference: 'REF123',
          duffelOrderId: 'ord123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resMismatch = await confirmPaymentAction({ bookingId, paymentId });
    assert.equal(resMismatch.ok, false);
    if (!resMismatch.ok) {
      assert.equal(resMismatch.reason, 'UPSTREAM_UNAVAILABLE');
    }
  });
}
