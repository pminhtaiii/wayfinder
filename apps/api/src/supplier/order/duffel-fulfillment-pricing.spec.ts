import { CreateOrderInput } from '@/payment-fulfillment/ports';
import { HttpStatus } from '@nestjs/common';
import {
  transport,
  adapter,
  mockOffersGet,
  mockControl,
  validCreateOrderInput,
  rawDuffelOrder,
  parsedRequestBody,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('createOrder', () => {
    it('derives Balance payment from fresh supplier offer total_amount and total_currency', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          total_amount: '245.50',
          total_currency: 'USD',
          slices: rawDuffelOrder.slices,
        },
      });

      const inputWithoutServices: CreateOrderInput = {
        ...validCreateOrderInput,
        services: undefined,
      };

      await adapter.createOrder(inputWithoutServices, mockControl);

      expect(parsedRequestBody()).toMatchObject({
        data: {
          payments: [
            {
              type: 'balance',
              amount: '245.50',
              currency: 'USD',
            },
          ],
        },
      });
    });

    it('throws UPSTREAM_UNAVAILABLE when offer is missing total_amount or total_currency', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          // missing total_amount and total_currency
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
        },
      });
    });

    it.each([
      { desc: 'missing total_amount', offer: { total_currency: 'GBP' } },
      { desc: 'missing total_currency', offer: { total_amount: '100.00' } },
      { desc: 'blank total_amount', offer: { total_amount: '   ', total_currency: 'GBP' } },
      {
        desc: 'whitespace total_amount',
        offer: { total_amount: ' 100.00 ', total_currency: 'GBP' },
      },
      {
        desc: 'nondecimal total_amount',
        offer: { total_amount: 'one_hundred', total_currency: 'GBP' },
      },
      { desc: 'negative total_amount', offer: { total_amount: '-50.00', total_currency: 'GBP' } },
      { desc: 'zero total_amount', offer: { total_amount: '0.00', total_currency: 'GBP' } },
      { desc: 'blank total_currency', offer: { total_amount: '100.00', total_currency: '   ' } },
      { desc: 'invalid total_currency', offer: { total_amount: '100.00', total_currency: 'US' } },
      {
        desc: 'mismatched offer id',
        offer: { id: 'off_other', total_amount: '100.00', total_currency: 'GBP' },
      },
      {
        desc: 'expired offer',
        offer: {
          total_amount: '100.00',
          total_currency: 'GBP',
          expires_at: '2020-01-01T00:00:00Z',
        },
      },
    ])(
      'rejects invalid or unusable offer pricing ($desc) before dispatch with zero POSTs',
      async ({ offer }): Promise<void> => {
        mockOffersGet.mockResolvedValueOnce({
          data: {
            id: offer.id ?? validCreateOrderInput.offerId,
            expires_at: offer.expires_at ?? '2099-01-01T00:00:00Z',
            passengers: [{ id: 'pas_test_1', type: 'adult' }],
            ...offer,
          },
        });

        await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject(
          {
            status: HttpStatus.BAD_GATEWAY,
            response: {
              code: 'UPSTREAM_UNAVAILABLE',
            },
          },
        );

        expect(transport.fetchCalls).toHaveLength(0);
      },
    );

    it('sums fresh flight offer price plus selected services (GBP120 flight + two GBP20 bags = GBP160) for Balance payment', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [
            {
              id: 'srv_bag_123',
              total_amount: '20.00',
              total_currency: 'GBP',
            },
          ],
          slices: rawDuffelOrder.slices,
        },
      });

      await adapter.createOrder(validCreateOrderInput, mockControl);

      expect(parsedRequestBody()).toMatchObject({
        data: {
          payments: [
            {
              type: 'balance',
              amount: '160.00',
              currency: 'GBP',
            },
          ],
        },
      });
    });

    it('rejects order with UPSTREAM_UNAVAILABLE and zero POSTs when a selected service is missing from offer available_services', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
        },
      });

      expect(transport.fetchCalls).toHaveLength(0);
    });

    it('rejects order with UPSTREAM_UNAVAILABLE and zero POSTs when aggregate duplicate service quantity exceeds maximum_quantity', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [
            {
              id: 'srv_bag_123',
              total_amount: '20.00',
              total_currency: 'GBP',
              maximum_quantity: 2,
            },
          ],
        },
      });

      const inputWithDuplicateServices: CreateOrderInput = {
        ...validCreateOrderInput,
        services: [
          { serviceId: 'srv_bag_123', quantity: 2 },
          { serviceId: 'srv_bag_123', quantity: 2 },
        ],
      };

      await expect(
        adapter.createOrder(inputWithDuplicateServices, mockControl),
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
        },
      });

      expect(transport.fetchCalls).toHaveLength(0);
    });

    it('rejects with UPSTREAM_UNAVAILABLE and zero POST mutations when fresh offer has missing or empty itinerary slices', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          slices: [],
        },
      });

      await expect(
        adapter.createOrder({ ...validCreateOrderInput, services: [] }, mockControl),
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
        },
      });

      expect(transport.fetchCalls).toHaveLength(0);
    });

    it('preserves exact decimal precision without floating point roundoff for large amounts ending in .99', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '90071992547409.99',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          slices: rawDuffelOrder.slices,
        },
      });

      const inputNoServices: CreateOrderInput = {
        ...validCreateOrderInput,
        services: undefined,
      };

      await adapter.createOrder(inputNoServices, mockControl);

      expect(parsedRequestBody()).toMatchObject({
        data: {
          payments: [
            {
              type: 'balance',
              amount: '90071992547409.99',
              currency: 'GBP',
            },
          ],
        },
      });
    });

    it('rejects order with UPSTREAM_UNAVAILABLE and zero POSTs when service currency mismatches offer currency', async (): Promise<void> => {
      mockOffersGet.mockResolvedValueOnce({
        data: {
          id: validCreateOrderInput.offerId,
          expires_at: '2099-01-01T00:00:00Z',
          total_amount: '120.00',
          total_currency: 'GBP',
          passengers: [{ id: 'pas_test_1', type: 'adult' }],
          available_services: [
            {
              id: 'srv_bag_123',
              total_amount: '20.00',
              total_currency: 'EUR',
            },
          ],
        },
      });

      await expect(adapter.createOrder(validCreateOrderInput, mockControl)).rejects.toMatchObject({
        status: HttpStatus.BAD_GATEWAY,
        response: {
          code: 'UPSTREAM_UNAVAILABLE',
        },
      });

      expect(transport.fetchCalls).toHaveLength(0);
    });
  });
});
