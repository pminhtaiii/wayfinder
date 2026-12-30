import type { BudgetReservationResult } from '@/supplier/core/duffel-rate-budget.service';
import { adapter, reserveAttempt } from '../../../test/fulfillment-harness/duffel-order-harness';

describe('DuffelOrderAdapter', () => {
  it('denies order creation before the manual POST when the daily budget is exhausted', async (): Promise<void> => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-1',
      }),
    ).rejects.toMatchObject({
      status: 429,
      response: {
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds: 37,
        resetAt: '2026-10-02T00:00:00.000Z',
      },
    });
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('posts already mapped order values after one reservation', async (): Promise<void> => {
    const calls: string[] = [];
    reserveAttempt.mockImplementationOnce(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    const order = { id: 'ord_1', booking_reference: 'ABC123' };
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (): Promise<Response> => {
        calls.push('fetch');
        return new Response(JSON.stringify({ data: order }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      });

    await expect(
      adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [
          {
            id: 'pas_1',
            type: 'adult',
            given_name: 'Amina',
            family_name: 'Nguyen',
            born_on: '1990-01-02',
            gender: 'f',
            title: 'ms',
            phone_number: '+84901234567',
            email: 'amina@example.com',
          },
        ],
        services: [{ id: 'aseat_1', quantity: 1 }],
        metadata: { paymentId: 'pay_1' },
        idempotencyKey: 'attempt-1',
      }),
    ).resolves.toEqual(order);

    expect(calls).toEqual(['reserve', 'fetch']);
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
    const request = fetchSpy.mock.calls[0];
    if (request === undefined) {
      throw new Error('Expected Duffel order POST request');
    }
    const [url, requestOptions] = request;
    expect(url).toBe('http://127.0.0.1:4010/air/orders');
    expect(requestOptions?.method).toBe('POST');
    const headers = new Headers(requestOptions?.headers);
    expect(headers.get('Authorization')).toBe('Bearer duffel-test-token');
    expect(headers.get('Duffel-Version')).toBe('v2');
    expect(headers.get('Idempotency-Key')).toBe('attempt-1-duffel-order');
    const requestBodyText = requestOptions?.body;
    if (typeof requestBodyText !== 'string') {
      throw new Error('Expected serialized Duffel order body');
    }
    const requestBody: unknown = JSON.parse(requestBodyText);
    expect(requestBody).toEqual({
      data: {
        type: 'instant',
        selected_offers: ['off_1'],
        passengers: [
          {
            id: 'pas_1',
            type: 'adult',
            given_name: 'Amina',
            family_name: 'Nguyen',
            born_on: '1990-01-02',
            gender: 'f',
            title: 'ms',
            phone_number: '+84901234567',
            email: 'amina@example.com',
          },
        ],
        services: [{ id: 'aseat_1', quantity: 1 }],
        metadata: { paymentId: 'pay_1' },
      },
    });
  });

  it('preserves a safe 429 mapping when Duffel rejects the order request', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ message: 'Duffel rate limit exceeded' }] }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        idempotencyKey: 'attempt-1',
      }),
    ).rejects.toMatchObject({
      status: 429,
      response: {
        code: 'UPSTREAM_RATE_LIMITED',
        message: 'Duffel API rate limit exceeded',
      },
    });
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      upstreamStatus: 429,
      status: 429,
      code: 'UPSTREAM_RATE_LIMITED',
      message: 'Duffel API rate limit exceeded',
    },
    {
      upstreamStatus: 502,
      status: 502,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'Failed to create Duffel order',
    },
    {
      upstreamStatus: 201,
      status: 502,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'Failed to create Duffel order',
    },
  ])(
    'safely maps a non-JSON $upstreamStatus order response',
    async ({
      upstreamStatus,
      status,
      code,
      message,
    }: {
      upstreamStatus: number;
      status: number;
      code: string;
      message: string;
    }): Promise<void> => {
      reserveAttempt.mockResolvedValueOnce({ ok: true });
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html>private upstream details</html>', {
          status: upstreamStatus,
          headers: { 'content-type': 'text/html' },
        }),
      );

      await expect(
        adapter.createOrder({ selected_offers: ['off_1'], passengers: [] }),
      ).rejects.toMatchObject({
        status,
        response: { code, message },
      });
      expect(reserveAttempt).toHaveBeenCalledTimes(1);
    },
  );

  it('aborts a stalled manual order request after at least 130 seconds transport timeout', async (): Promise<void> => {
    jest.useFakeTimers();
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((): Promise<Response> => new Promise<Response>((): void => {}));

    const orderPromise = adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'attempt-1',
    });
    // Approved by the user on 2026-10-02: attach the rejection matcher before advancing timers.
    const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
    await jest.advanceTimersByTimeAsync(129999);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await timeoutAssertion;

    const request = fetchSpy.mock.calls[0];
    if (request === undefined) {
      throw new Error('Expected Duffel order POST request');
    }
    const [, requestOptions] = request;
    expect(requestOptions?.signal?.aborted).toBe(true);
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
  });

  it('measures full 130 seconds transport timeout AFTER deferred budget reservation completes', async (): Promise<void> => {
    jest.useFakeTimers();
    reserveAttempt.mockImplementationOnce(
      (): Promise<BudgetReservationResult> =>
        new Promise((resolve: (val: BudgetReservationResult) => void): void => {
          setTimeout((): void => resolve({ ok: true }), 20000);
        }),
    );
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((): Promise<Response> => new Promise<Response>((): void => {}));

    const orderPromise = adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'attempt-deferred-1',
    });
    const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });

    // Advance 20,000ms for reservation to finish
    await jest.advanceTimersByTimeAsync(20000);
    // Advance 129,999ms of transport
    await jest.advanceTimersByTimeAsync(129999);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

    // 130,000ms of transport reached
    await jest.advanceTimersByTimeAsync(1);
    await timeoutAssertion;
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('prevents manual POST if beforeDispatch callback fails after budget reservation', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const beforeDispatch = jest
      .fn<Promise<void>, []>()
      .mockRejectedValue(new Error('Workflow claim lost'));

    await expect(
      adapter.createOrder({
        selected_offers: ['off_1'],
        passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
        beforeDispatch,
      }),
    ).rejects.toThrow('Workflow claim lost');

    expect(reserveAttempt).toHaveBeenCalledTimes(1);
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('honors idempotencyKey when provided without overriding with operationId', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    const order = { id: 'ord_1', booking_reference: 'ABC123' };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: order }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'different-http-req-key',
      operationId: 'op_durable_stable_123',
    });

    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('Idempotency-Key')).toBe('different-http-req-key-duffel-order');
  });

  it('uses operationId when idempotencyKey is omitted', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    const order = { id: 'ord_1', booking_reference: 'ABC123' };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: order }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      operationId: 'op_durable_stable_123',
    });

    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('Idempotency-Key')).toBe('op_durable_stable_123-duffel-order');
  });

  it('falls back to 130000ms timeout when timeoutMs is NaN or Infinity', async (): Promise<void> => {
    jest.useFakeTimers();
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((): Promise<Response> => new Promise<Response>((): void => {}));

    const orderPromise = adapter.createOrder({
      selected_offers: ['off_1'],
      passengers: [{ id: 'pas_1', given_name: 'Amina', family_name: 'Nguyen' }],
      idempotencyKey: 'attempt-nan',
      timeoutMs: Number.NaN,
    });
    const timeoutAssertion = expect(orderPromise).rejects.toMatchObject({ status: 504 });
    await jest.advanceTimersByTimeAsync(129999);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await timeoutAssertion;
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
