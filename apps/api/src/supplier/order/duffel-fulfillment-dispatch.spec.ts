import {
  PortInvocationControl,
  SupplierInvocationControl,
  PreparedDispatchAttempt,
} from '@/payment-fulfillment/ports';
import { HttpStatus } from '@nestjs/common';
import {
  transport,
  SdkResponse,
  adapter,
  mockOffersGet,
  mockOrdersGet,
  mockOrdersList,
  mockCancellationCreate,
  mockCancellationConfirm,
  mockCancellationsList,
  cacheCheck,
  mockControl,
  validCreateOrderInput,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('Adverse transport acceptance cases', () => {
    it('rejects createOrder when payment_status is missing or awaiting_payment is true', async (): Promise<void> => {
      const invalidOrder = {
        ...rawDuffelOrder,
        payment_status: undefined,
      };
      transport.fetchResponseBody = { data: invalidOrder };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('observeOrder returns UNRESOLVED for ID-only order without evidence', async (): Promise<void> => {
      mockOrdersGet.mockResolvedValueOnce({ data: { id: 'ord_id_only' } });

      const obs = await adapter.observeOrder('ord_id_only', mockControl);
      expect(obs.outcome).toBe('UNRESOLVED');
      expect(obs.confirmed).toBe(false);
    });

    it('discoverCandidates returns UNRESOLVED even with single matched candidate', async (): Promise<void> => {
      const orderData = {
        ...rawDuffelOrder,
        id: 'ord_single_1',
        offer_id: 'off_test_123',
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        payment_status: { awaiting_payment: false },
        metadata: { bookingIntentId: 'intent_r2', paymentId: 'pay_123' },
      };
      mockOrdersList.mockResolvedValueOnce({ data: [orderData], meta: { after: null } });

      const res = await adapter.discoverCandidates(
        {
          bookingIntentId: 'intent_r2',
          paymentId: 'pay_123',
          offerId: 'off_test_123',
          supplierEnvironment: 'test',
          supplierAccountId: 'acc_test_123',
          expectedDepartureDate: '2026-10-01T10:00:00Z',
          expectedItinerary: [
            {
              originIata: 'LHR',
              destinationIata: 'JFK',
              departureDate: '2026-10-01T10:00:00Z',
              arrivalDate: '2026-10-01T12:00:00Z',
            },
          ],
          expectedPassengers: [
            {
              givenName: 'John',
              familyName: 'Doe',
              dateOfBirth: '1990-01-01',
              type: 'adult',
            },
          ],
        },
        mockControl,
      );
      expect(res.outcome).toBe('UNRESOLVED');
      expect(res.matchStatus).toBe('SINGLE_MATCHED');
    });

    it('observeOrderCancellation is read-only and does not create cancellation quotes', async (): Promise<void> => {
      mockCancellationsList.mockResolvedValueOnce({
        data: [{ id: 'ore_1', order_id: 'ord_1', confirmed_at: '2026-10-10T01:00:00Z' }],
        meta: { after: null },
      });

      const obs = await adapter.observeOrderCancellation('ord_1', mockControl);
      expect(mockCancellationCreate).not.toHaveBeenCalled();
      expect(mockCancellationsList).toHaveBeenCalled();
      expect(obs.outcome).toBe('CONFIRMED');
    });

    it('cancelOrder returns failure when confirmed order_id mismatches requested target', async (): Promise<void> => {
      mockCancellationCreate.mockResolvedValueOnce({
        data: { id: 'quote_1', order_id: 'ord_1' },
      });
      mockCancellationConfirm.mockResolvedValueOnce({
        data: { id: 'quote_1', order_id: 'ord_wrong', confirmed_at: '2026-10-10T01:00:00Z' },
      });

      const outcome = await adapter.cancelOrder('ord_1', mockControl);
      expect(outcome.success).toBe(false);
      expect(outcome.status).toBe('ORDER_MISMATCH');
    });

    it('createOrder requests return_available_services when services are present', async (): Promise<void> => {
      let requestedOptions: unknown;
      mockOffersGet.mockImplementationOnce(
        async (id: string, opts?: unknown): Promise<SdkResponse> => {
          requestedOptions = opts;
          return {
            data: {
              id,
              expires_at: '2099-01-01T00:00:00Z',
              total_amount: '120.00',
              total_currency: 'GBP',
              passengers: [{ id: 'pas_test_1', type: 'adult' }],
              available_services: [
                { id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' },
              ],
              slices: [
                {
                  segments: [
                    {
                      origin: { iata_code: 'LHR' },
                      destination: { iata_code: 'JFK' },
                      departing_at: '2026-10-01T10:00:00Z',
                      arriving_at: '2026-10-01T12:00:00Z',
                    },
                  ],
                },
              ],
            },
          };
        },
      );

      await adapter.createOrder(validCreateOrderInput, mockControl);
      expect(requestedOptions).toEqual({ return_available_services: true });
    });

    it('createOrder rejects non-positive service quantity', async (): Promise<void> => {
      const badInput = {
        ...validCreateOrderInput,
        services: [{ serviceId: 'srv_bag_123', quantity: -1 }],
      };

      await expect(adapter.createOrder(badInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('observeOrderPayment returns UNRESOLVED for blank ID, negative amount, or invalid currency', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '',
                order_id: 'ord_123',
                type: 'balance',
                amount: '-12',
                currency: '???',
                status: 'succeeded',
              },
            ],
            meta: { after: null },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const obs = await adapter.observeOrderPayment('ord_123', mockControl);
      expect(obs.outcome).toBe('UNRESOLVED');
    });

    it('honors control.idempotencyKey directly and checks beforeInvoke admission', async (): Promise<void> => {
      let capturedIdempotencyKey: string | undefined;
      jest
        .spyOn(global, 'fetch')
        .mockImplementationOnce(
          async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            const headers: unknown = init?.headers;
            if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
              const val = Reflect.get(headers, 'Idempotency-Key');
              if (typeof val === 'string') capturedIdempotencyKey = val;
            }
            return new Response(
              JSON.stringify({
                data: {
                  ...rawDuffelOrder,
                  total_amount: '160.00',
                  total_currency: 'GBP',
                },
              }),
              {
                status: 201,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          },
        );

      const customControl: PortInvocationControl = {
        idempotencyKey: 'durable-provider-key',
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
      };

      await adapter.createOrder(validCreateOrderInput, customControl);
      expect(customControl.beforeInvoke).toHaveBeenCalled();
      expect(capturedIdempotencyKey).toBe('durable-provider-key-duffel-order');
    });

    it('rechecks ownership immediately after budget reservation in observeOrder before sending read dispatch', async (): Promise<void> => {
      let budgetChecked = false;
      const authControl: PortInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async (): Promise<void> => {
          if (budgetChecked) {
            throw new Error('Ownership lost after budget reservation');
          }
        }),
      };

      cacheCheck.mockImplementationOnce(
        async (): Promise<{ allowed: boolean; storeError: boolean }> => {
          budgetChecked = true;
          return { allowed: true, storeError: false };
        },
      );

      const observation = await adapter.observeOrder('ord_known_1', authControl);

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(mockOrdersGet).not.toHaveBeenCalled();
    });

    it('passes late sanitized order evidence to onLateOrderEvidence sink when createOrder times out', async (): Promise<void> => {
      jest.useFakeTimers();
      let lateSinkCalledWith: unknown = undefined;
      const supplierControl: SupplierInvocationControl = {
        operationId: 'op_late_1',
        attemptId: 'att_late_1',
        claimFence: 1n,
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
        timeoutMs: 1000,
        onLateOrderEvidence: jest
          .fn()
          .mockImplementation(async (evidence: unknown): Promise<void> => {
            lateSinkCalledWith = evidence;
          }),
      };

      let resolveFetch!: (res: Response) => void;
      jest.spyOn(global, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((resolve: (res: Response) => void): void => {
          resolveFetch = resolve;
        });
      });

      const createPromise = adapter.createOrder(validCreateOrderInput, supplierControl);
      const timeoutAssertion = expect(createPromise).rejects.toMatchObject({ status: 504 });

      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      await jest.advanceTimersByTimeAsync(130001);
      await timeoutAssertion;

      // Late response arrives after timeout
      resolveFetch(
        new Response(
          JSON.stringify({
            data: {
              ...rawDuffelOrder,
              id: 'ord_late_success',
              booking_reference: 'LATER1',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      // Allow event loop tick for promise resolution
      for (let i = 0; i < 20; i++) await Promise.resolve();
      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(supplierControl.onLateOrderEvidence).toHaveBeenCalledTimes(1);
      expect(lateSinkCalledWith).toMatchObject({
        operationId: 'op_late_1',
        attemptId: 'att_late_1',
        claimFence: 1n,
        orderId: 'ord_late_success',
        bookingReference: 'LATER1',
        rawStatus: 'confirmed',
      });
      jest.useRealTimers();
    });

    it('binds late order evidence to actual prepared dispatch attempt identity rather than outer attempt ID', async (): Promise<void> => {
      jest.useFakeTimers();
      let lateSinkCalledWith: unknown = undefined;
      const supplierControl: SupplierInvocationControl = {
        operationId: 'op_late_1',
        attemptId: 'outer-attempt-late-1',
        claimFence: 1n,
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
        prepareDispatchAttempt: async (): Promise<PreparedDispatchAttempt> => ({
          attemptId: 'prepared-late-attempt-1',
          beforeDispatch: async (): Promise<void> => {},
        }),
        timeoutMs: 1000,
        onLateOrderEvidence: jest
          .fn()
          .mockImplementation(async (evidence: unknown): Promise<void> => {
            lateSinkCalledWith = evidence;
          }),
      };

      let resolveFetch!: (res: Response) => void;
      jest.spyOn(global, 'fetch').mockImplementationOnce((): Promise<Response> => {
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      });

      const createPromise = adapter.createOrder(validCreateOrderInput, supplierControl);
      const timeoutAssertion = expect(createPromise).rejects.toMatchObject({ status: 504 });

      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      await jest.advanceTimersByTimeAsync(130001);
      await timeoutAssertion;

      resolveFetch(
        new Response(
          JSON.stringify({
            data: {
              ...rawDuffelOrder,
              id: 'ord_late_success',
              booking_reference: 'LATER1',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      for (let i = 0; i < 20; i++) await Promise.resolve();
      for (let i = 0; i < 20; i++) await Promise.resolve();

      expect(supplierControl.onLateOrderEvidence).toHaveBeenCalledTimes(1);
      expect(lateSinkCalledWith).toMatchObject({
        operationId: 'op_late_1',
        attemptId: 'prepared-late-attempt-1',
        claimFence: 1n,
        orderId: 'ord_late_success',
        bookingReference: 'LATER1',
        rawStatus: 'confirmed',
      });
      jest.useRealTimers();
    });

    it('createOrder rejects offer with missing ID or expired freshness', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: undefined,
          expires_at: '2020-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });
  });
});
