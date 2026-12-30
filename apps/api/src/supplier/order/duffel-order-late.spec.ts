import { Logger } from '@nestjs/common';
import { adapter, reserveAttempt } from '../../../test/fulfillment-harness/duffel-order-harness';

describe('DuffelOrderAdapter', () => {
  it('does not abort signal at timeout when onLateOrderEvidence is provided, delivering delayed response to sink', async (): Promise<void> => {
    jest.useFakeTimers();
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    let resolveFetch!: (res: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce((url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (init?.signal instanceof AbortSignal) {
          capturedSignal = init.signal;
        }
        return new Promise<Response>((resolve: (res: Response) => void): void => {
          resolveFetch = resolve;
        });
      });

    let lateEvidenceCalled: unknown = undefined;
    const onLateOrderEvidence = jest.fn(async (rawOrder: unknown): Promise<void> => {
      lateEvidenceCalled = rawOrder;
    });

    const orderPromise = adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'attempt-late-1',
      onLateOrderEvidence,
    });

    const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
    await jest.advanceTimersByTimeAsync(130000);
    await timeoutAssertion;

    expect(capturedSignal?.aborted).toBe(false);

    resolveFetch(
      new Response(JSON.stringify({ data: { id: 'ord_delayed_201' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(onLateOrderEvidence).toHaveBeenCalledWith({ id: 'ord_delayed_201' });
    expect(lateEvidenceCalled).toEqual({ id: 'ord_delayed_201' });
    jest.useRealTimers();
  });

  it('handles late error without unhandled rejection when delayed order creation fails after timeout', async (): Promise<void> => {
    jest.useFakeTimers();
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    let rejectFetch!: (err: unknown) => void;
    jest.spyOn(globalThis, 'fetch').mockImplementationOnce((): Promise<Response> => {
      return new Promise<Response>((_, reject: (err: unknown) => void): void => {
        rejectFetch = reject;
      });
    });

    const onLateOrderEvidence = jest.fn();
    const orderPromise = adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'attempt-late-err',
      onLateOrderEvidence,
    });

    const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
    await jest.advanceTimersByTimeAsync(130000);
    await timeoutAssertion;

    // Delayed error arrives
    rejectFetch(new Error('Delayed socket reset'));
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(onLateOrderEvidence).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  describe('late order evidence bounded delivery and privacy (R6)', () => {
    it('classifies late sink failure with sanitized metadata without leaking stack or error message', async (): Promise<void> => {
      jest.useFakeTimers();
      reserveAttempt.mockResolvedValueOnce({ ok: true });
      let resolveFetch!: (res: Response) => void;
      jest.spyOn(globalThis, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((resolve: (res: Response) => void): void => {
          resolveFetch = resolve;
        });
      });

      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const onLateOrderEvidence = jest
        .fn()
        .mockRejectedValue(new Error('Sensitive database token postgres://secret@db/auth'));

      const orderPromise = adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-late-leak',
        operationId: 'op_r6_1',
        attemptId: 'att_r6_1',
        onLateOrderEvidence,
      });

      const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
      await jest.advanceTimersByTimeAsync(130000);
      await timeoutAssertion;

      resolveFetch(
        new Response(JSON.stringify({ data: { id: 'ord_delayed_priv' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );

      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(errorSpy).toHaveBeenCalled();
      const logArgs = errorSpy.mock.calls[0];
      const loggedPayload: unknown = JSON.parse(typeof logArgs[0] === 'string' ? logArgs[0] : '{}');
      expect(loggedPayload).toEqual({
        event: 'LATE_ORDER_EVIDENCE_SINK_FAILED',
        classification: 'SINK_DELIVERY_FAILURE',
        operationId: 'op_r6_1',
        attemptId: 'att_r6_1',
      });
      // Second argument (stack) must be absent/empty or sanitized, not raw error stack
      expect(logArgs[1]).toBeUndefined();
      errorSpy.mockRestore();
      jest.useRealTimers();
    });

    it('classifies stalled late sink with bounded delivery limit and SINK_DELIVERY_TIMEOUT', async (): Promise<void> => {
      jest.useFakeTimers();
      reserveAttempt.mockResolvedValueOnce({ ok: true });
      let resolveFetch!: (res: Response) => void;
      jest.spyOn(globalThis, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((resolve: (res: Response) => void): void => {
          resolveFetch = resolve;
        });
      });

      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      // Stalled sink never resolves
      const onLateOrderEvidence = jest.fn((): Promise<void> => new Promise<void>((): void => {}));

      const orderPromise = adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-stalled-sink',
        operationId: 'op_stalled_1',
        attemptId: 'att_stalled_1',
        onLateOrderEvidence,
      });

      const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
      await jest.advanceTimersByTimeAsync(130000);
      await timeoutAssertion;

      resolveFetch(
        new Response(JSON.stringify({ data: { id: 'ord_delayed_stall' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );

      for (let i = 0; i < 20; i++) await Promise.resolve();

      // Advance timers by bounded delivery limit (10000ms)
      await jest.advanceTimersByTimeAsync(10000);
      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(errorSpy).toHaveBeenCalled();
      const logArgs = errorSpy.mock.calls[0];
      const loggedPayload: unknown = JSON.parse(typeof logArgs[0] === 'string' ? logArgs[0] : '{}');
      expect(loggedPayload).toEqual({
        event: 'LATE_ORDER_EVIDENCE_SINK_FAILED',
        classification: 'SINK_DELIVERY_TIMEOUT',
        operationId: 'op_stalled_1',
        attemptId: 'att_stalled_1',
      });
      errorSpy.mockRestore();
      jest.useRealTimers();
    });

    it('classifies late provider failure with sanitized metadata without leaking raw error text', async (): Promise<void> => {
      jest.useFakeTimers();
      reserveAttempt.mockResolvedValueOnce({ ok: true });
      let rejectFetch!: (err: unknown) => void;
      jest.spyOn(globalThis, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((_, reject: (err: unknown) => void): void => {
          rejectFetch = reject;
        });
      });

      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const onLateOrderEvidence = jest.fn();

      const orderPromise = adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-late-prov-leak',
        operationId: 'op_prov_1',
        attemptId: 'att_prov_1',
        onLateOrderEvidence,
      });

      const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
      await jest.advanceTimersByTimeAsync(130000);
      await timeoutAssertion;

      rejectFetch(new Error('Duffel internal error with customer token secret_tok_123'));
      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(warnSpy).toHaveBeenCalled();
      const logArgs = warnSpy.mock.calls[0];
      const loggedPayload: unknown = JSON.parse(typeof logArgs[0] === 'string' ? logArgs[0] : '{}');
      expect(loggedPayload).toEqual({
        event: 'LATE_ORDER_PROVIDER_REQUEST_FAILED',
        classification: 'PROVIDER_DISPATCH_FAILURE',
        operationId: 'op_prov_1',
        attemptId: 'att_prov_1',
      });
      expect(logArgs[1]).toBeUndefined();
      warnSpy.mockRestore();
      jest.useRealTimers();
    });

    it('omits unsafe operationId and attemptId containing email, tokens, newlines, or exceeding length bounds from structured logs', async (): Promise<void> => {
      jest.useFakeTimers();
      reserveAttempt.mockResolvedValueOnce({ ok: true });
      let resolveFetch!: (res: Response) => void;
      jest.spyOn(globalThis, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((resolve: (res: Response) => void): void => {
          resolveFetch = resolve;
        });
      });

      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const onLateOrderEvidence = jest.fn().mockRejectedValue(new Error('sink failure'));

      const unsafeEmailOpId = 'sensitive.user@example.test';
      const unsafeNewlineAttemptId = 'token_abc123\nINJECTION';

      const orderPromise = adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-unsafe-ids',
        operationId: unsafeEmailOpId,
        attemptId: unsafeNewlineAttemptId,
        onLateOrderEvidence,
      });

      const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
      await jest.advanceTimersByTimeAsync(130000);
      await timeoutAssertion;

      resolveFetch(
        new Response(JSON.stringify({ data: { id: 'ord_delayed_unsafe' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );

      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(errorSpy).toHaveBeenCalled();
      const logArgs = errorSpy.mock.calls[0];
      const loggedPayload: unknown = JSON.parse(typeof logArgs[0] === 'string' ? logArgs[0] : '{}');
      expect(loggedPayload).toEqual({
        event: 'LATE_ORDER_EVIDENCE_SINK_FAILED',
        classification: 'SINK_DELIVERY_FAILURE',
        operationId: null,
        attemptId: null,
      });
      errorSpy.mockRestore();
      jest.useRealTimers();
    });
  });
});
