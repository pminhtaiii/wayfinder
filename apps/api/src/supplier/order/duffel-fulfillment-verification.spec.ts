import { CreateOrderInput, PortInvocationControl } from '@/payment-fulfillment/ports';
import { HttpStatus } from '@nestjs/common';
import {
  transport,
  adapter,
  mockOffersGet,
  mockControl,
  validCreateOrderInput,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('create result verification', () => {
    it('rejects null or malformed order body with UPSTREAM_UNAVAILABLE', async (): Promise<void> => {
      transport.fetchResponseBody = { data: null };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });
    it('rejects createOrder when fresh offer has empty slices (missing expected itinerary)', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [{ id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' }],
          slices: [],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel fresh offer missing authoritative slices',
        },
      });
    });

    it('rejects createOrder when fresh offer segment is missing arrival time', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [{ id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' }],
          slices: [
            {
              segments: [
                {
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'JFK' },
                  departing_at: '2026-10-01T10:00:00Z',
                },
              ],
            },
          ],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel fresh offer segment missing arrival time',
        },
      });
    });

    it('rejects createOrder when fresh offer segment arrival time precedes departure time', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [{ id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' }],
          slices: [
            {
              segments: [
                {
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'JFK' },
                  departing_at: '2026-10-01T10:00:00Z',
                  arriving_at: '2026-10-01T08:00:00Z',
                },
              ],
            },
          ],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel fresh offer segment arrival time precedes departure time',
        },
      });
    });

    it('rejects createOrder when returned order segment arrival time mismatches fresh offer', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          slices: [
            {
              duration: 'PT2H',
              segments: [
                {
                  id: 'seg_1',
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'JFK' },
                  departing_at: '2026-10-01T10:00:00Z',
                  arriving_at: '2026-10-01T15:00:00Z',
                },
              ],
            },
          ],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order segment arrival time mismatches fresh offer',
        },
      });
    });

    it('rejects order with blank or empty order ID', async (): Promise<void> => {
      transport.fetchResponseBody = { data: { ...rawDuffelOrder, id: '   ' } };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order with blank or empty booking reference', async (): Promise<void> => {
      transport.fetchResponseBody = { data: { ...rawDuffelOrder, booking_reference: '   ' } };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when payment_status indicates awaiting_payment (pending payment)', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          payment_status: { awaiting_payment: true },
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order with mismatched bookingIntentId in returned metadata', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          metadata: { bookingIntentId: 'wrong-intent-id', paymentId: 'pay_123' },
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order with wrong passenger identities despite equal passenger count', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [
            {
              id: 'pas_test_1',
              given_name: 'CompletelyDifferentPerson',
              family_name: 'Doe',
              born_on: '1990-01-01',
            },
          ],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order with missing or empty itinerary slices', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          slices: [],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned passenger identity lacks required names or date of birth', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [{ id: 'pas_test_1' }],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned itinerary segments lack origin or destination matching fresh offer', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          slices: [{ segments: [{}] }],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned total amount or currency mismatches calculated offer pricing', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          total_amount: '0.01',
          total_currency: 'USD',
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned passenger ID mismatches prepared provider passenger ID', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [
            {
              id: 'pas_wrong_provider_id',
              given_name: 'John',
              family_name: 'Doe',
              born_on: '1990-01-01',
              type: 'adult',
            },
          ],
          total_amount: '160.00',
          total_currency: 'GBP',
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned slice/segment departure date mismatches offer', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [{ id: 'srv_bag_123', total_amount: '20.00', total_currency: 'GBP' }],
          slices: [
            {
              segments: [
                {
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'CDG' },
                  departing_at: '2026-11-01T10:00:00Z',
                  arriving_at: '2026-11-01T12:00:00Z',
                },
              ],
            },
          ],
        },
      });

      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          slices: [
            {
              duration: 'PT2H',
              segments: [
                {
                  id: 'seg_1',
                  origin: { iata_code: 'LHR' },
                  destination: { iata_code: 'CDG' },
                  departing_at: '2026-12-15T10:00:00Z',
                  arriving_at: '2026-12-15T12:00:00Z',
                },
              ],
            },
          ],
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned passenger type is missing', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [
            {
              id: 'pas_test_1',
              given_name: 'John',
              family_name: 'Doe',
              born_on: '1990-01-01',
            },
          ],
          total_amount: '160.00',
          total_currency: 'GBP',
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned passenger type mismatches expected passenger type', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [
            {
              id: 'pas_test_1',
              given_name: 'John',
              family_name: 'Doe',
              born_on: '1990-01-01',
              type: 'child',
            },
          ],
          total_amount: '160.00',
          total_currency: 'GBP',
        },
      };

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('rejects order when returned total amount or currency is missing', async (): Promise<void> => {
      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          total_amount: null,
          total_currency: null,
        },
      };

      const authControl: PortInvocationControl = {
        ...mockControl,
        operationId: 'op_authoritative_create',
        attemptId: 'att_authoritative_create',
      };

      await expect(adapter.createOrder(validCreateOrderInput, authControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: { code: 'UPSTREAM_UNAVAILABLE' },
      });
    });

    it('accepts order when input passenger uses local booking ID and returned order uses prepared supplier passenger ID', async (): Promise<void> => {
      const inputWithLocalId: CreateOrderInput = {
        ...validCreateOrderInput,
        passengers: [
          {
            ...validCreateOrderInput.passengers[0],
            id: 'local-passenger-booking-1',
          },
        ],
      };

      transport.fetchResponseBody = {
        data: {
          ...rawDuffelOrder,
          passengers: [
            {
              id: 'pas_test_1',
              given_name: 'John',
              family_name: 'Doe',
              born_on: '1990-01-01',
              type: 'adult',
            },
          ],
          total_amount: '160.00',
          total_currency: 'GBP',
          slices: rawDuffelOrder.slices,
        },
      };

      const outcome = await adapter.createOrder(inputWithLocalId, mockControl);
      expect(outcome.orderId).toBe('ord_duffel_123');
    });
  });
});
