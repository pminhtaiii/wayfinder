import { DuffelError } from '@duffel/api';
import { DuffelRateBudgetService } from '@/supplier/core/duffel-rate-budget.service';
import type { BudgetReservationResult } from '@/supplier/core/duffel-rate-budget.service';
import { DUFFEL_SDK, DUFFEL_SDK_CONFIGURATION } from '@/supplier/core/duffel-core.module';
import { Test } from '@nestjs/testing';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import {
  SdkResponse,
  adapter,
  reserveAttempt,
  createCancellation,
  confirmCancellation,
  getOrder,
  getOffer,
} from '../../../test/fulfillment-harness/duffel-order-harness';

describe('DuffelOrderAdapter', () => {
  it('passes return_available_services option to offers.get when requested', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    getOffer.mockResolvedValueOnce({ data: { id: 'off_svc_1' } });

    await adapter.getOfferById('off_svc_1', 4500, { return_available_services: true });

    expect(getOffer).toHaveBeenCalledWith('off_svc_1', { return_available_services: true });
  });

  it('returns the raw cancellation quote after reserving immediately before SDK create', async (): Promise<void> => {
    const calls: string[] = [];
    const quote = {
      id: 'oc_1',
      order_id: 'ord_1',
      refund_amount: '75.00',
      refund_currency: 'GBP',
      expires_at: '2026-10-03T00:00:00.000Z',
      refundable: true,
    };
    reserveAttempt.mockImplementationOnce(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    createCancellation.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('quote');
      return { data: quote };
    });

    await expect(adapter.createCancellationQuote('ord_1')).resolves.toEqual(quote);

    expect(calls).toEqual(['reserve', 'quote']);
    expect(createCancellation).toHaveBeenCalledWith({ order_id: 'ord_1' });
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
  });

  it('maps a confirmed quote while reserving immediately before SDK confirm', async (): Promise<void> => {
    const calls: string[] = [];
    const cancellation = {
      id: 'oc_1',
      order_id: 'ord_1',
      confirmed_at: '2026-10-02T10:00:00.000Z',
      refund_amount: '75.00',
      refund_currency: 'GBP',
    };
    reserveAttempt.mockImplementationOnce(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    confirmCancellation.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('confirm');
      return { data: cancellation };
    });

    await expect(adapter.confirmCancellationQuote('oc_1')).resolves.toEqual({
      id: 'oc_1',
      order_id: 'ord_1',
      status: 'CONFIRMED',
      refund_amount: '75.00',
      refund_currency: 'GBP',
      refundable: true,
      confirmed_at: '2026-10-02T10:00:00.000Z',
    });

    expect(calls).toEqual(['reserve', 'confirm']);
    expect(confirmCancellation).toHaveBeenCalledWith('oc_1');
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
  });

  it('cancels through separately reserved quote and confirm requests', async (): Promise<void> => {
    const calls: string[] = [];
    const confirmation = { id: 'oc_1', status: 'confirmed' };
    reserveAttempt.mockImplementation(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    createCancellation.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('quote');
      return { data: { id: 'oc_1' } };
    });
    confirmCancellation.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('confirm');
      return { data: confirmation };
    });

    await expect(adapter.cancelOrder('ord_1')).resolves.toEqual(confirmation);

    expect(calls).toEqual(['reserve', 'quote', 'reserve', 'confirm']);
    expect(createCancellation).toHaveBeenCalledWith({ order_id: 'ord_1' });
    expect(confirmCancellation).toHaveBeenCalledWith('oc_1');
    expect(reserveAttempt).toHaveBeenCalledTimes(2);
  });

  it('returns the active recovery snapshot after reserving before order retrieval', async (): Promise<void> => {
    const calls: string[] = [];
    const order = { id: 'ord_1', cancelled_at: null, cancellation: null };
    reserveAttempt.mockImplementationOnce(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    getOrder.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('get');
      return { data: order };
    });

    await expect(adapter.retrieveOrder('ord_1')).resolves.toEqual({
      id: 'ord_1',
      order_id: 'ord_1',
      status: 'ACTIVE',
      cancelled_at: null,
      cancellation_id: null,
    });

    expect(calls).toEqual(['reserve', 'get']);
    expect(getOrder).toHaveBeenCalledWith('ord_1');
  });

  it('does not mark status as CANCELLED when cancelled_at is invalid timestamp', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    getOrder.mockResolvedValueOnce({
      data: {
        id: 'ord_invalid_cancel',
        cancelled_at: 'not-a-date',
      },
    });

    await expect(adapter.retrieveOrder('ord_invalid_cancel')).resolves.toEqual({
      id: 'ord_invalid_cancel',
      order_id: 'ord_invalid_cancel',
      status: 'ACTIVE',
      cancelled_at: null,
      cancellation_id: null,
    });
  });

  it('returns the cancelled recovery snapshot when Duffel confirms cancellation', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true });
    getOrder.mockResolvedValueOnce({
      data: {
        id: 'ord_2',
        cancelled_at: null,
        cancellation: { id: 'oc_2', confirmed_at: '2026-10-02T10:00:00.000Z' },
      },
    });

    await expect(adapter.retrieveOrder('ord_2')).resolves.toEqual({
      id: 'ord_2',
      order_id: 'ord_2',
      status: 'CANCELLED',
      cancelled_at: null,
      cancellation_id: 'oc_2',
    });
    expect(reserveAttempt).toHaveBeenCalledTimes(1);
    expect(getOrder).toHaveBeenCalledWith('ord_2');
  });

  it('returns the complete raw order after reserving before order retrieval', async (): Promise<void> => {
    const calls: string[] = [];
    const order = {
      id: 'ord_3',
      booking_reference: 'DEF456',
      slices: [{ id: 'sli_1' }],
      passengers: [{ id: 'pas_1', email: 'amina@example.com' }],
    };
    reserveAttempt.mockImplementationOnce(async (): Promise<BudgetReservationResult> => {
      calls.push('reserve');
      return { ok: true };
    });
    getOrder.mockImplementationOnce(async (): Promise<SdkResponse> => {
      calls.push('get');
      return { data: order };
    });

    await expect(adapter.retrieveCompleteOrder('ord_3')).resolves.toEqual(order);

    expect(calls).toEqual(['reserve', 'get']);
    expect(getOrder).toHaveBeenCalledWith('ord_3');
  });

  it('denies standalone cancellation calls before reaching either SDK operation', async (): Promise<void> => {
    const expectedDenial = {
      status: 429,
      response: {
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds: 37,
        resetAt: '2026-10-02T00:00:00.000Z',
      },
    };

    await expect(adapter.createCancellationQuote('ord_4')).rejects.toMatchObject(expectedDenial);
    await expect(adapter.confirmCancellationQuote('oc_4')).rejects.toMatchObject(expectedDenial);

    expect(reserveAttempt).toHaveBeenCalledTimes(2);
    expect(createCancellation).not.toHaveBeenCalled();
    expect(confirmCancellation).not.toHaveBeenCalled();
  });

  it('stops cancellation when the confirm reservation is denied', async (): Promise<void> => {
    reserveAttempt.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({
      ok: false,
      error: 'EXHAUSTED',
      retryAfterSeconds: 37,
      resetAt: '2026-10-02T00:00:00.000Z',
    });
    createCancellation.mockResolvedValueOnce({ data: { id: 'oc_5' } });

    await expect(adapter.cancelOrder('ord_5')).rejects.toMatchObject({
      status: 429,
      response: {
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds: 37,
        resetAt: '2026-10-02T00:00:00.000Z',
      },
    });

    expect(reserveAttempt).toHaveBeenCalledTimes(2);
    expect(createCancellation).toHaveBeenCalledTimes(1);
    expect(confirmCancellation).not.toHaveBeenCalled();
  });

  it('denies both retrieval operations before order SDK calls', async (): Promise<void> => {
    const expectedDenial = {
      status: 429,
      response: {
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds: 37,
        resetAt: '2026-10-02T00:00:00.000Z',
      },
    };

    await expect(adapter.retrieveOrder('ord_6')).rejects.toMatchObject(expectedDenial);
    await expect(adapter.retrieveCompleteOrder('ord_6')).rejects.toMatchObject(expectedDenial);

    expect(reserveAttempt).toHaveBeenCalledTimes(2);
    expect(getOrder).not.toHaveBeenCalled();
  });

  it('returns generic errors for cancellation confirmation and order retrieval failures', async (): Promise<void> => {
    const privateProviderMessage = 'Private Duffel provider response details';
    const sdkError = new DuffelError({
      meta: { request_id: 'req_private', status: 502 },
      errors: [
        {
          code: 'private_provider_error',
          documentation_url: 'https://duffel.com/docs/api/overview/errors',
          message: privateProviderMessage,
          title: 'Private provider failure',
          type: 'invalid_request_error',
        },
      ],
      headers: Object.assign(new Headers(), { raw: (): Record<string, string[]> => ({}) }),
    });
    sdkError.message = privateProviderMessage;
    reserveAttempt.mockResolvedValue({ ok: true });
    confirmCancellation.mockRejectedValue(sdkError);
    getOrder.mockRejectedValue(sdkError);

    await expect(adapter.confirmCancellationQuote('oc_private')).rejects.toMatchObject({
      status: 502,
      response: {
        code: 'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
        message: 'Failed to confirm Duffel cancellation quote',
      },
    });
    await expect(adapter.retrieveOrder('ord_private')).rejects.toMatchObject({
      status: 502,
      response: {
        code: 'UPSTREAM_ORDER_RETRIEVAL_FAILED',
        message: 'Failed to retrieve Duffel order',
      },
    });
    await expect(adapter.retrieveCompleteOrder('ord_private')).rejects.toMatchObject({
      status: 502,
      response: {
        code: 'UPSTREAM_ORDER_RETRIEVAL_FAILED',
        message: 'Failed to retrieve Duffel order',
      },
    });
  });

  it('treats nonstring meta.after as incomplete pagination in listPayments', async (): Promise<void> => {
    reserveAttempt.mockResolvedValue({ ok: true });
    jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          data: [{ id: 'pay_1', order_id: 'ord_1', status: 'failed' }],
          meta: { after: 123 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await adapter.listPayments('ord_1');
    expect(result.isComplete).toBe(false);
  });

  it('treats missing or undefined meta.after as incomplete pagination, requiring documented null/empty termination', async (): Promise<void> => {
    reserveAttempt.mockResolvedValue({ ok: true });
    jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          data: [{ id: 'pay_1', order_id: 'ord_1', status: 'failed' }],
          meta: {},
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await adapter.listPayments('ord_1');
    expect(result.isComplete).toBe(false);
  });

  describe('listOrders pagination completeness (R2)', () => {
    it('listOrders treats numeric or non-string meta.after as incomplete non-terminal pagination', async (): Promise<void> => {
      const reserveAttempt = jest.fn().mockResolvedValue({ ok: true });
      const ordersListMock = jest.fn().mockResolvedValue({
        data: [{ id: 'ord_1' }],
        meta: { after: 123 },
      });
      const testModule = await Test.createTestingModule({
        providers: [
          DuffelOrderAdapter,
          { provide: DuffelRateBudgetService, useValue: { reserveAttempt } },
          { provide: DUFFEL_SDK, useValue: { orders: { list: ordersListMock } } },
          {
            provide: DUFFEL_SDK_CONFIGURATION,
            useValue: { token: 'duffel-test-token', basePath: 'http://127.0.0.1:4010' },
          },
        ],
      }).compile();
      const orderAdapter = testModule.get(DuffelOrderAdapter);

      const res = await orderAdapter.listOrders();
      expect(res.data).toHaveLength(1);
      expect(res.isTerminal).toBe(false);
      expect(res.isComplete).toBe(false);
      await testModule.close();
    });

    it('listOrders treats documented null or empty meta.after as terminal complete pagination', async (): Promise<void> => {
      const reserveAttempt = jest.fn().mockResolvedValue({ ok: true });
      const ordersListMock = jest.fn().mockResolvedValue({
        data: [{ id: 'ord_1' }],
        meta: { after: null },
      });
      const testModule = await Test.createTestingModule({
        providers: [
          DuffelOrderAdapter,
          { provide: DuffelRateBudgetService, useValue: { reserveAttempt } },
          { provide: DUFFEL_SDK, useValue: { orders: { list: ordersListMock } } },
          {
            provide: DUFFEL_SDK_CONFIGURATION,
            useValue: { token: 'duffel-test-token', basePath: 'http://127.0.0.1:4010' },
          },
        ],
      }).compile();
      const orderAdapter = testModule.get(DuffelOrderAdapter);

      const res = await orderAdapter.listOrders();
      expect(res.data).toHaveLength(1);
      expect(res.isTerminal).toBe(true);
      expect(res.isComplete).toBe(true);
      expect(res.meta?.after).toBeNull();
      await testModule.close();
    });
  });
});
