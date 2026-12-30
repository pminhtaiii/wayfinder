import {
  CreateOrderInput,
  FulfillmentGatewayPort,
  PortInvocationControl,
} from '@/payment-fulfillment/ports';
import { DuffelFulfillmentAdapter } from './duffel-fulfillment.adapter';
import {
  transport,
  SdkResponse,
  adapter,
  mockOffersGet,
  boundaryOrder,
  mockControl,
  validCreateOrderInput,
  rawDuffelOrder,
  fallbackEvidence,
  passengerEnrichment,
  parsedRequestBody,
  createTestModule,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('Semaphore Configuration & Defaults', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('initializes with default semaphore parameters (10, 100, 5000) when env vars are absent', async () => {
      delete process.env.DUFFEL_ADMISSION_ACTIVE_LIMIT;
      delete process.env.DUFFEL_ADMISSION_QUEUE_LIMIT;
      delete process.env.DUFFEL_ADMISSION_TIMEOUT_MS;

      const sem = (await createTestModule()).get(DuffelFulfillmentAdapter).semaphore;

      expect(sem.activeLimit).toBe(10);
      expect(sem.queueLimit).toBe(100);
      expect(sem.timeoutMs).toBe(5000);
    });

    it('configures semaphore limits from environment variables when provided', async () => {
      process.env.DUFFEL_ADMISSION_ACTIVE_LIMIT = '5';
      process.env.DUFFEL_ADMISSION_QUEUE_LIMIT = '15';
      process.env.DUFFEL_ADMISSION_TIMEOUT_MS = '2500';

      const sem = (await createTestModule()).get(DuffelFulfillmentAdapter).semaphore;

      expect(sem.activeLimit).toBe(5);
      expect(sem.queueLimit).toBe(15);
      expect(sem.timeoutMs).toBe(2500);
    });

    it.each([
      ['DUFFEL_ADMISSION_ACTIVE_LIMIT', '5workers'],
      ['DUFFEL_ADMISSION_ACTIVE_LIMIT', '2.5'],
      ['DUFFEL_ADMISSION_ACTIVE_LIMIT', '-1'],
      ['DUFFEL_ADMISSION_ACTIVE_LIMIT', '0'],
      ['DUFFEL_ADMISSION_QUEUE_LIMIT', '5workers'],
      ['DUFFEL_ADMISSION_QUEUE_LIMIT', '2.5'],
      ['DUFFEL_ADMISSION_QUEUE_LIMIT', '-1'],
      ['DUFFEL_ADMISSION_QUEUE_LIMIT', '0'],
      ['DUFFEL_ADMISSION_TIMEOUT_MS', '5workers'],
      ['DUFFEL_ADMISSION_TIMEOUT_MS', '2.5'],
      ['DUFFEL_ADMISSION_TIMEOUT_MS', '-1'],
      ['DUFFEL_ADMISSION_TIMEOUT_MS', '0'],
    ])('throws an Error naming the variable when %s is set to %p', async (envVar, invalidValue) => {
      process.env[envVar] = invalidValue;
      await expect(createTestModule()).rejects.toThrow(
        `Invalid configuration for ${envVar}: "${invalidValue}"`,
      );
    });
  });

  describe('createOrder', () => {
    it('maps the provider request, calls beforeInvoke before offer lookup, and redacts PII', async () => {
      mockControl.beforeInvoke = jest.fn().mockImplementation(async () => {
        boundaryOrder.push('beforeInvoke');
      });

      const outcome = await adapter.createOrder(validCreateOrderInput, mockControl);

      expect(boundaryOrder).toEqual(['beforeInvoke', 'offerLookup', 'orderPost']);
      expect(mockOffersGet).toHaveBeenCalledWith('off_test_123', {
        return_available_services: true,
      });
      expect(transport.fetchCalls[0]?.input).toBe('http://127.0.0.1:4010/air/orders');
      expect(transport.fetchCalls[0]?.init?.method).toBe('POST');
      expect(transport.fetchCalls[0]?.init?.headers).toMatchObject({
        'Idempotency-Key': 'idem_key_123-duffel-order',
      });
      expect(parsedRequestBody()).toEqual({
        data: {
          type: 'instant',
          selected_offers: ['off_test_123'],
          passengers: [
            {
              id: 'pas_test_1',
              given_name: 'John',
              family_name: 'Doe',
              born_on: '1990-01-01',
              gender: 'u',
              title: 'mr',
              phone_number: '+1234567890',
              email: 'john.doe@example.com',
            },
          ],
          payments: [
            {
              type: 'balance',
              amount: '160.00',
              currency: 'GBP',
            },
          ],
          services: [{ id: 'srv_bag_123', quantity: 2 }],
          metadata: { bookingIntentId: 'intent_123', paymentId: 'pay_123' },
        },
      });

      expect(outcome.orderId).toBe('ord_duffel_123');
      expect(outcome.bookingReference).toBe('ABCDEF');

      // Verify PII redaction on evidence
      const passengerEvidence = outcome.evidence.passengers?.[0];
      expect(passengerEvidence?.email).toBe('REDACTED');
      expect(passengerEvidence?.born_on).toBe('REDACTED');
      expect(passengerEvidence?.given_name).toBe('REDACTED');
      expect(passengerEvidence?.family_name).toBe('REDACTED');
      expect(passengerEvidence?.phone_number).toBe('REDACTED');
      expect(passengerEvidence?.id).toBe('pas_test_1');

      // Verify original raw order was not mutated
      expect(rawDuffelOrder.passengers[0].email).toBe('john.doe@example.com');
    });

    it('authoritative creation retains linkage metadata for no-service orders independent of services', async (): Promise<void> => {
      const authControl: PortInvocationControl = {
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
        operationId: 'op_durable_123',
        attemptId: 'att_exec_1',
      };
      const inputNoServices: CreateOrderInput = {
        ...validCreateOrderInput,
        services: undefined,
      };

      await adapter.createOrder(inputNoServices, authControl);

      expect(parsedRequestBody()).toMatchObject({
        data: {
          metadata: {
            bookingIntentId: 'intent_123',
            paymentId: 'pay_123',
            operationId: 'op_durable_123',
            attemptId: 'att_exec_1',
          },
        },
      });
    });

    it('performs read-only offer preflight before fenced PREPARED beforeInvoke dispatch boundary', async (): Promise<void> => {
      const orderTrace: string[] = [];
      mockOffersGet.mockImplementationOnce(async (): Promise<SdkResponse> => {
        orderTrace.push('preflightOfferLookup');
        return {
          data: {
            id: validCreateOrderInput.offerId,
            expires_at: '2099-01-01T00:00:00Z',
            passengers: [{ id: 'pas_test_1', type: 'adult' }],
            total_amount: '120.00',
            total_currency: 'GBP',
            available_services: [
              { id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' },
            ],
            slices: rawDuffelOrder.slices,
          },
        };
      });

      const authControl: PortInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async (): Promise<void> => {
          orderTrace.push('fencedBeforeInvoke');
        }),
        operationId: 'op_trace_123',
        attemptId: 'att_trace_1',
      };

      await adapter.createOrder(validCreateOrderInput, authControl);

      expect(orderTrace).toEqual(['preflightOfferLookup', 'fencedBeforeInvoke']);
    });

    it('retains supplier idempotency key derived from durable operationId across differing HTTP keys', async (): Promise<void> => {
      const authControl: PortInvocationControl = {
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
        operationId: 'op_durable_stable_key',
        attemptId: 'att_1',
      };
      const inputDiffHttpKey: CreateOrderInput = {
        ...validCreateOrderInput,
        idempotencyKey: 'different-http-request-key-999',
      };

      await adapter.createOrder(inputDiffHttpKey, authControl);

      expect(transport.fetchCalls[0]?.init?.headers).toMatchObject({
        'Idempotency-Key': 'op_durable_stable_key-duffel-order',
      });
    });

    it('passes undefined services when services list is empty or omitted', async () => {
      const inputWithoutServices: CreateOrderInput = {
        ...validCreateOrderInput,
        services: [],
      };

      await adapter.createOrder(inputWithoutServices, mockControl);

      expect(parsedRequestBody()).not.toHaveProperty('data.services');
      // Human approved 2026-10-02: legacy createOrder omits metadata without a services array.
      expect(parsedRequestBody()).not.toHaveProperty('data.metadata');
      expect(parsedRequestBody()).toMatchObject({ data: { selected_offers: ['off_test_123'] } });
    });

    it('releases permit and never calls the SDK if beforeInvoke fails', async () => {
      mockControl.beforeInvoke = jest.fn().mockRejectedValue(new Error('Pre-flight lock failed'));

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toThrow(
        'Pre-flight lock failed',
      );

      expect(mockOffersGet).not.toHaveBeenCalled();
      expect(transport.fetchCalls).toHaveLength(0);
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and propagates upstream error when duffelService.createOrder throws', async () => {
      transport.fetchError = new Error('Upstream Duffel error on createOrder');

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toThrow(
        'Upstream Duffel error on createOrder',
      );

      expect(mockControl.beforeInvoke).toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('persists redacted evidence without leaking passenger passports, emails, or phone numbers', async () => {
      const duffelOrderWithSensitivePii = {
        ...rawDuffelOrder,
        passengers: [
          {
            id: 'pas_test_1',
            given_name: 'John',
            family_name: 'Doe',
            born_on: '1990-01-01',
            type: 'adult',
            email: 'john.doe@example.com',
            phone_number: '+1234567890',
            passport_number: 'US-PASS-999888',
            identity_documents: [{ unique_identifier: 'US-PASS-999888' }],
          },
        ],
      };

      transport.fetchResponseBody = { data: duffelOrderWithSensitivePii };

      const outcome = await adapter.createOrder(validCreateOrderInput, mockControl);

      const serializedEvidence = JSON.stringify(outcome.evidence);
      expect(serializedEvidence).not.toContain('US-PASS-999888');
      expect(serializedEvidence).not.toContain('john.doe@example.com');
      expect(serializedEvidence).not.toContain('+1234567890');
      expect(serializedEvidence).toContain('"email":"REDACTED"');
      expect(serializedEvidence).toContain('"phone_number":"REDACTED"');
    });
  });

  describe('FULFILLMENT_GATEWAY_PORT contract conformance', () => {
    it('implements FulfillmentGatewayPort interface with createOrder, cancelOrder, and retrieveOrderSnapshot', () => {
      const port: FulfillmentGatewayPort = adapter;
      expect(typeof port.createOrder).toBe('function');
      expect(typeof port.cancelOrder).toBe('function');
      expect(typeof port.retrieveOrderSnapshot).toBe('function');
    });

    it('characterizes that cancellation quote generation is handled outside the fulfillment port', () => {
      // The port is intentionally narrow (governs execution and retrieval).
      // Cancellation quotes are generated by cancellation domain services rather than the fulfillment gateway port.
      expect('createCancellationQuote' in adapter).toBe(false);
    });

    it('requires PortInvocationControl with beforeInvoke for all port operations', async () => {
      const rejectControl: PortInvocationControl = {
        beforeInvoke: jest.fn().mockRejectedValue(new Error('Fencing token rejected')),
      };

      await expect(adapter.createOrder(validCreateOrderInput, rejectControl)).rejects.toThrow(
        'Fencing token rejected',
      );
      await expect(adapter.cancelOrder('ord_123', rejectControl)).rejects.toThrow(
        'Fencing token rejected',
      );
      await expect(
        adapter.retrieveOrderSnapshot(
          'ord_123',
          fallbackEvidence,
          passengerEnrichment,
          'contact@example.com',
          rejectControl,
        ),
      ).rejects.toThrow('Fencing token rejected');

      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });
});
