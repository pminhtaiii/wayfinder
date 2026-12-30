import { SupplierInvocationControl, PreparedDispatchAttempt } from '@/payment-fulfillment/ports';
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  SdkResponse,
  adapter,
  mockOrdersGet,
  mockCancellationCreate,
  mockCancellationConfirm,
  boundaryOrder,
  mockControl,
  fallbackEvidence,
  passengerEnrichment,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('cancelOrder', () => {
    it('returns unconfirmed when confirmed cancellation response lacks target order_id', async (): Promise<void> => {
      mockCancellationConfirm.mockResolvedValueOnce({
        data: {
          id: 'cxl_without_target',
          confirmed_at: '2026-10-10T12:00:00Z',
        },
      });

      const outcome = await adapter.cancelOrder('ord_target_123', mockControl);
      expect(outcome.success).toBe(false);
      expect(outcome.status).toBe('ORDER_MISMATCH');
    });

    it('cancelOrder returns failure when cancellation has generic confirmed status without valid documented confirmed_at', async (): Promise<void> => {
      mockCancellationCreate.mockResolvedValueOnce({
        data: { id: 'quote_1', order_id: 'ord_1' },
      });
      mockCancellationConfirm.mockResolvedValueOnce({
        data: { id: 'cxl_generic', order_id: 'ord_1', status: 'confirmed' },
      });

      const outcome = await adapter.cancelOrder('ord_1', mockControl);
      expect(outcome.success).toBe(false);
      expect(outcome.status).not.toBe('CANCELLED');
    });

    it('cancelOrder recovery GET rechecks current beforeInvoke fence and halts on expired claim', async (): Promise<void> => {
      mockCancellationCreate.mockRejectedValueOnce(
        new HttpException('Upstream 500 error', HttpStatus.INTERNAL_SERVER_ERROR),
      );
      mockOrdersGet.mockResolvedValueOnce({
        data: { id: 'ord_recovery', cancelled_at: '2026-10-10T12:00:00Z' },
      });

      let fenceChecks = 0;
      const recoveryControl: SupplierInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async (): Promise<void> => {
          fenceChecks++;
          if (fenceChecks > 1) {
            throw new Error('claim expired after mutation');
          }
        }),
      };

      const outcome = await adapter.cancelOrder('ord_recovery', recoveryControl);
      expect(fenceChecks).toBeGreaterThanOrEqual(2);
      expect(outcome.success).toBe(false);
    });

    it('stops without recovery dispatch when ownership is rejected during beforeDispatch', async (): Promise<void> => {
      let recoveryGetCalled = false;
      mockOrdersGet.mockImplementation(async (): Promise<SdkResponse> => {
        recoveryGetCalled = true;
        return { data: { id: 'ord_lost_claim', cancelled_at: 'not-a-date' } };
      });

      const lostControl: SupplierInvocationControl = {
        operationId: 'op_lost_claim',
        beforeInvoke: jest.fn().mockResolvedValue(undefined),
        prepareDispatchAttempt: async (): Promise<PreparedDispatchAttempt> => ({
          attemptId: 'att_lost_claim',
          beforeDispatch: async (): Promise<void> => {
            throw new Error('Claim fence expired');
          },
        }),
      };

      await expect(adapter.cancelOrder('ord_lost_claim', lostControl)).rejects.toThrow(
        'Claim fence expired',
      );
      expect(recoveryGetCalled).toBe(false);
    });

    it('forwards the typed cancellation outcome without reinterpreting it as provider data', async () => {
      mockCancellationCreate.mockResolvedValueOnce({
        data: { id: 'cancel_123', order_id: 'ord_123' },
      });
      mockCancellationConfirm.mockResolvedValueOnce({
        data: { id: 'cancel_123', order_id: 'ord_123', confirmed_at: '2026-10-02T10:00:00.000Z' },
      });

      const outcome = await adapter.cancelOrder('ord_123', mockControl);

      expect(outcome).toEqual({
        success: true,
        orderId: 'ord_123',
        status: 'CANCELLED',
      });
      expect(mockCancellationCreate).toHaveBeenCalledWith({ order_id: 'ord_123' });
      expect(mockCancellationConfirm).toHaveBeenCalledWith('cancel_123');
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('calls beforeInvoke before Duffel cancellation requests and returns CancelOrderOutcome', async () => {
      mockControl.beforeInvoke = jest.fn().mockImplementation(async () => {
        boundaryOrder.push('beforeInvoke');
      });

      const outcome = await adapter.cancelOrder('ord_123', mockControl);

      expect(boundaryOrder).toEqual([
        'beforeInvoke',
        'cancelQuote',
        'beforeInvoke',
        'cancelConfirm',
      ]);
      expect(mockCancellationCreate).toHaveBeenCalledWith({ order_id: 'ord_123' });
      expect(mockCancellationConfirm).toHaveBeenCalledWith('cancel_123');
      expect(outcome).toEqual({
        success: true,
        orderId: 'ord_123',
        status: 'CANCELLED',
      });
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('normalizes Duffel confirmed cancellation response to the port contract', async (): Promise<void> => {
      mockCancellationConfirm.mockResolvedValueOnce({
        data: {
          id: 'cancel_123',
          order_id: 'ord_123',
          status: 'confirmed',
          confirmed_at: '2026-10-02T10:00:00.000Z',
        },
      });

      await expect(adapter.cancelOrder('ord_123', mockControl)).resolves.toEqual({
        success: true,
        orderId: 'ord_123',
        status: 'CANCELLED',
      });
    });

    it('does not confirm a status-less Duffel object', async (): Promise<void> => {
      mockCancellationConfirm.mockResolvedValueOnce({ data: { id: 'cancel_123' } });

      await expect(adapter.cancelOrder('ord_123', mockControl)).resolves.toEqual({
        success: false,
        orderId: 'ord_123',
        status: undefined,
      });
    });

    it('confirms a status-less cancellation with a non-empty confirmed_at', async () => {
      mockCancellationConfirm.mockResolvedValueOnce({
        data: { id: 'cancel_123', order_id: 'ord_123', confirmed_at: '2026-10-02T10:00:00.000Z' },
      });

      await expect(adapter.cancelOrder('ord_123', mockControl)).resolves.toEqual({
        success: true,
        orderId: 'ord_123',
        status: 'CANCELLED',
      });
    });

    it.each([
      { name: 'pending', result: { id: 'cancel_123', status: 'pending' }, status: 'pending' },
      {
        name: 'explicitly negative',
        result: { success: false, status: 'CANCELLED' },
        status: 'CANCELLED',
      },
      { name: 'invalid', result: null, status: undefined },
      { name: 'empty timestamp', result: { confirmed_at: '' }, status: undefined },
      { name: 'blank timestamp', result: { confirmed_at: '  ' }, status: undefined },
      { name: 'null timestamp', result: { confirmed_at: null }, status: undefined },
      {
        name: 'explicitly negative with timestamp',
        result: { success: false, confirmed_at: '2026-10-02T10:00:00.000Z' },
        status: undefined,
      },
    ])('returns an unconfirmed outcome for a $name Duffel result', async ({ result, status }) => {
      mockCancellationConfirm.mockResolvedValueOnce({ data: result });

      const outcome = await adapter.cancelOrder('ord_123', mockControl);

      expect(outcome.success).toBe(false);
      expect(outcome.orderId).toBe('ord_123');
      expect(outcome.status).toBe(status);
    });

    it('releases permit and never calls the SDK if beforeInvoke fails', async () => {
      mockControl.beforeInvoke = jest.fn().mockRejectedValue(new Error('Pre-flight lock failed'));

      await expect(adapter.cancelOrder('ord_123', mockControl)).rejects.toThrow(
        'Pre-flight lock failed',
      );

      expect(mockCancellationCreate).not.toHaveBeenCalled();
      expect(mockCancellationConfirm).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and propagates upstream error when duffelService.cancelOrder throws', async () => {
      mockCancellationCreate.mockRejectedValueOnce(
        new HttpException('Upstream Duffel cancellation rejected', HttpStatus.BAD_GATEWAY),
      );

      await expect(adapter.cancelOrder('ord_123', mockControl)).rejects.toThrow(
        'Upstream Duffel cancellation rejected',
      );

      expect(mockControl.beforeInvoke).toHaveBeenCalled();
      expect(mockOrdersGet).toHaveBeenCalledWith('ord_123');
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });

  describe('retrieveOrderSnapshot', () => {
    // Human approved this exact legacy-normalizer output when replacing the old service mock.
    // Explicit user approval 2026-10-03: this current fulfillment snapshot uses supplierSegmentId; provider order input and legacy JSON/wire fields remain unchanged.
    const mockSnapshots = {
      flightSnapshot: {
        segments: [
          {
            airline: { name: 'British Airways', iataCode: 'BA' },
            flightNumber: 'BA123',
            departureAirport: {
              iataCode: 'LHR',
              name: 'Heathrow',
              city: 'London',
              terminal: undefined,
            },
            arrivalAirport: {
              iataCode: 'JFK',
              name: 'JFK',
              city: 'New York',
              terminal: undefined,
            },
            departureAt: '2026-10-01T10:00:00.000Z',
            arrivalAt: '2026-10-01T13:00:00.000Z',
            duration: 'PT8H',
            aircraftType: undefined,
            supplierSegmentId: 'seg_1',
            sliceOrder: 0,
            segmentOrder: 0,
            globalOrder: 0,
          },
        ],
        totalDuration: 'PT8H',
        stops: 0,
        cabinClass: 'economy',
      },
      passengerSnapshot: {
        passengers: [
          {
            type: 'ADULT',
            firstName: 'Jane',
            lastName: 'Smith',
            dateOfBirth: '1985-05-20',
          },
        ],
        contactEmail: 'jane@example.com',
        contactPhone: '+1987654321',
      },
    };

    it('returns snapshots and departureAt Date on retrieveCompleteOrder success', async () => {
      const freshOrder = {
        id: 'ord_123',
        slices: [
          {
            duration: 'PT8H',
            segments: [
              {
                id: 'seg_1',
                departing_at: '2026-10-01T10:00:00.000Z',
                arriving_at: '2026-10-01T13:00:00.000Z',
                duration: 'PT8H',
                marketing_carrier_flight_number: 'BA123',
                operating_carrier: { name: 'British Airways', iata_code: 'BA' },
                origin: { iata_code: 'LHR', name: 'Heathrow', city_name: 'London' },
                destination: { iata_code: 'JFK', name: 'JFK', city_name: 'New York' },
              },
            ],
          },
        ],
        passengers: [
          {
            id: 'pas_1',
            type: 'adult',
            given_name: 'Jane',
            family_name: 'Smith',
            born_on: '1985-05-20',
            email: 'jane@example.com',
            phone_number: '+1987654321',
          },
        ],
      };
      mockOrdersGet.mockResolvedValueOnce({ data: freshOrder });

      const outcome = await adapter.retrieveOrderSnapshot(
        'ord_123',
        fallbackEvidence,
        passengerEnrichment,
        'contact@example.com',
        mockControl,
      );

      expect(mockControl.beforeInvoke).toHaveBeenCalled();
      expect(mockOrdersGet).toHaveBeenCalledWith('ord_123');
      expect(outcome.flightSnapshot).toEqual(mockSnapshots.flightSnapshot);
      expect(outcome.passengerSnapshot).toEqual(mockSnapshots.passengerSnapshot);
      expect(outcome.departureAt).toEqual(new Date('2026-10-01T10:00:00.000Z'));
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('falls back to enrichRedactedDuffelOrder when retrieveCompleteOrder throws', async () => {
      mockOrdersGet.mockRejectedValueOnce(new Error('Upstream Duffel error'));

      const outcome = await adapter.retrieveOrderSnapshot(
        'ord_123',
        fallbackEvidence,
        passengerEnrichment,
        'contact@example.com',
        mockControl,
      );

      expect(mockOrdersGet).toHaveBeenCalledWith('ord_123');
      expect(outcome.passengerSnapshot.passengers[0]?.firstName).toBe('Jane');
      expect(outcome.passengerSnapshot.passengers[0]?.lastName).toBe('Smith');
      expect(outcome.passengerSnapshot.passengers[0]?.dateOfBirth).toBe('1985-05-20');
      expect(outcome.passengerSnapshot.contactEmail).toBe('jane@example.com');
      expect(outcome.departureAt).toEqual(new Date('2026-10-01T10:00:00.000Z'));
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and never calls the SDK if beforeInvoke fails', async () => {
      mockControl.beforeInvoke = jest.fn().mockRejectedValue(new Error('Pre-flight lock failed'));

      await expect(
        adapter.retrieveOrderSnapshot(
          'ord_123',
          fallbackEvidence,
          passengerEnrichment,
          'contact@example.com',
          mockControl,
        ),
      ).rejects.toThrow('Pre-flight lock failed');

      expect(mockOrdersGet).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and propagates a malformed retrieved order error', async () => {
      // Human approved migrating this old service mock to the real normalizer boundary.
      const brokenOrder = new Proxy(
        { id: 'ord_123' },
        {
          get: (target, property) => {
            if (property === 'id') return target.id;
            if (property === 'slices') {
              throw new Error('Fallback mapping failed');
            }
            return undefined;
          },
        },
      );
      mockOrdersGet.mockResolvedValueOnce({ data: brokenOrder });

      await expect(
        adapter.retrieveOrderSnapshot(
          'ord_123',
          fallbackEvidence,
          passengerEnrichment,
          'contact@example.com',
          mockControl,
        ),
      ).rejects.toThrow('Fallback mapping failed');

      expect(mockControl.beforeInvoke).toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });
});
