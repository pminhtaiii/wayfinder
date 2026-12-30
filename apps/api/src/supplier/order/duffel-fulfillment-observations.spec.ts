import { isAuthoritativeFulfillmentGateway } from '@/payment-fulfillment/ports';
import {
  adapter,
  mockOrdersGet,
  mockCancellationsList,
  mockControl,
  rawDuffelOrder,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('Authoritative Fulfillment Gateway Port', () => {
    it('satisfies isAuthoritativeFulfillmentGateway predicate', () => {
      expect(isAuthoritativeFulfillmentGateway(adapter)).toBe(true);
    });

    describe('observeOrder', () => {
      it('observes a known active paid order as CONFIRMED with linkage facts', async (): Promise<void> => {
        const orderData = {
          ...rawDuffelOrder,
          id: 'ord_known_1',
          booking_reference: 'REF123',
          payment_status: { awaiting_payment: false },
          metadata: { bookingIntentId: 'intent_123', paymentId: 'pay_123' },
        };
        mockOrdersGet.mockResolvedValueOnce({ data: orderData });

        const observation = await adapter.observeOrder('ord_known_1', mockControl);

        expect(observation.outcome).toBe('CONFIRMED');
        expect(observation.confirmed).toBe(true);
        expect(observation.orderId).toBe('ord_known_1');
        expect(observation.bookingReference).toBe('REF123');
        expect(observation.provenance.provider).toBe('DUFFEL');
        expect(observation.provenance.source).toBe('AUTHORITATIVE_READ');
        expect(observation.linkage).toMatchObject({
          observedOrderId: 'ord_known_1',
          knownOrderMatched: true,
          observedBookingIntentId: 'intent_123',
          observedPaymentId: 'pay_123',
        });
      });

      it('observes an order awaiting payment as NONFINAL', async (): Promise<void> => {
        const orderData = {
          ...rawDuffelOrder,
          id: 'ord_awaiting_1',
          payment_status: { awaiting_payment: true },
        };
        mockOrdersGet.mockResolvedValueOnce({ data: orderData });

        const observation = await adapter.observeOrder('ord_awaiting_1', mockControl);

        expect(observation.outcome).toBe('NONFINAL');
        expect(observation.confirmed).toBe(false);
        expect(observation.rawStatus).toBe('awaiting_payment');
      });

      it('observes a cancelled order as DEFINITIVE_FAILURE', async (): Promise<void> => {
        const orderData = {
          ...rawDuffelOrder,
          id: 'ord_cancelled_1',
          cancelled_at: '2026-10-02T10:00:00Z',
        };
        mockOrdersGet.mockResolvedValueOnce({ data: orderData });

        const observation = await adapter.observeOrder('ord_cancelled_1', mockControl);

        expect(observation.outcome).toBe('DEFINITIVE_FAILURE');
        expect(observation.confirmed).toBe(false);
      });

      it('observes a missing or unavailable order as UNRESOLVED without inventing success or failure', async (): Promise<void> => {
        mockOrdersGet.mockRejectedValueOnce(
          Object.assign(new Error('Order not found'), { status: 404 }),
        );

        const observation = await adapter.observeOrder('ord_missing_1', mockControl);

        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.confirmed).toBe(false);
      });

      it('observes mismatched returned order ID as UNRESOLVED with knownOrderMatched false', async (): Promise<void> => {
        const orderData = {
          ...rawDuffelOrder,
          id: 'ord_different_999',
        };
        mockOrdersGet.mockResolvedValueOnce({ data: orderData });

        const observation = await adapter.observeOrder('ord_target_111', mockControl);

        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.linkage.knownOrderMatched).toBe(false);
      });

      it('observes order lacking metadata linkage or valid itinerary/passengers as UNRESOLVED', async (): Promise<void> => {
        mockOrdersGet.mockResolvedValueOnce({
          data: {
            ...rawDuffelOrder,
            id: 'ord_known_1',
            metadata: {},
            slices: [{}],
            passengers: [{ id: 'pas_test_1' }],
          },
        });

        const observation = await adapter.observeOrder('ord_known_1', mockControl);

        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.confirmed).toBe(false);
      });

      it('does not treat invalid cancelled_at timestamp as definitive cancellation', async (): Promise<void> => {
        mockOrdersGet.mockResolvedValueOnce({
          data: {
            ...rawDuffelOrder,
            id: 'ord_known_1',
            cancelled_at: 'invalid-date',
          },
        });

        const observation = await adapter.observeOrder('ord_known_1', mockControl);

        expect(observation.outcome).not.toBe('DEFINITIVE_FAILURE');
      });
    });

    describe('observeOrderCancellation', () => {
      it('observes confirmed cancellation with parsed refund amount and currency', async (): Promise<void> => {
        mockCancellationsList.mockResolvedValueOnce({
          data: [
            {
              id: 'cancel_123',
              order_id: 'ord_123',
              confirmed_at: '2026-10-02T10:00:00Z',
              refund_amount: '120.00',
              refund_currency: 'GBP',
            },
          ],
          meta: { after: null },
        });

        const observation = await adapter.observeOrderCancellation('ord_123', mockControl);

        expect(observation.outcome).toBe('CONFIRMED');
        expect(observation.confirmed).toBe(true);
        expect(observation.refundAmount).toBe(120);
        expect(observation.refundCurrency).toBe('GBP');
        expect(observation.linkage.knownOrderMatched).toBe(true);
      });

      it('observes unconfirmed quote without confirmed_at as NONFINAL without invented zeros', async (): Promise<void> => {
        mockCancellationsList.mockResolvedValueOnce({
          data: [
            {
              id: 'cancel_quote_1',
              order_id: 'ord_123',
              confirmed_at: null,
              refund_amount: null,
              status: 'pending',
            },
          ],
          meta: { after: null },
        });

        const observation = await adapter.observeOrderCancellation('ord_123', mockControl);

        expect(observation.outcome).toBe('NONFINAL');
        expect(observation.confirmed).toBe(false);
        expect(observation.refundAmount).toBeUndefined();
      });

      it('observes cancellation with mismatched order_id as UNRESOLVED with knownOrderMatched false', async (): Promise<void> => {
        mockCancellationsList.mockResolvedValueOnce({
          data: [
            {
              id: 'cancel_diff_1',
              order_id: 'ord_different_999',
              confirmed_at: '2026-10-02T10:00:00Z',
            },
          ],
          meta: { after: null },
        });

        const observation = await adapter.observeOrderCancellation('ord_target_123', mockControl);

        expect(observation.outcome).toBe('UNRESOLVED');
        expect(observation.linkage.knownOrderMatched).toBe(false);
      });

      it('returns UNRESOLVED when cancellation pagination is incomplete due to repeated or truncated cursor', async (): Promise<void> => {
        jest.spyOn(adapter['orderAdapter'], 'listOrderCancellations').mockResolvedValueOnce({
          cancellations: [
            {
              id: 'cxl_p1',
              order_id: 'ord_trunc_cxl',
              confirmed_at: '2026-10-10T12:00:00Z',
              refund_amount: '120.00',
              refund_currency: 'GBP',
            },
          ],
          isComplete: false,
        });

        const observation = await adapter.observeOrderCancellation('ord_trunc_cxl', mockControl);
        expect(observation.outcome).toBe('UNRESOLVED');
      });

      it('rejects non-decimal refund amount 0x20 and does not invent rawStatus confirmed when absent', async (): Promise<void> => {
        jest.spyOn(adapter['orderAdapter'], 'listOrderCancellations').mockResolvedValueOnce({
          cancellations: [
            {
              id: 'cxl_hex_refund',
              order_id: 'ord_hex_refund',
              confirmed_at: '2026-10-10T12:00:00Z',
              refund_amount: '0x20',
              refund_currency: 'GBP',
            },
          ],
          isComplete: true,
        });

        const observation = await adapter.observeOrderCancellation('ord_hex_refund', mockControl);
        expect(observation.refundAmount).toBeUndefined();
        expect(observation.rawStatus).toBeNull();
      });

      it('chooses confirmed cancellation over earlier pending quote and rejects invalid refund amount or currency', async (): Promise<void> => {
        mockCancellationsList.mockResolvedValueOnce({
          data: [
            {
              id: 'cancel_quote_1',
              order_id: 'ord_123',
              confirmed_at: null,
              status: 'pending',
            },
            {
              id: 'cancel_done_1',
              order_id: 'ord_123',
              confirmed_at: '2026-10-02T10:00:00Z',
              refund_amount: 'Infinity',
              refund_currency: '???',
            },
          ],
          meta: { after: null },
        });

        const observation = await adapter.observeOrderCancellation('ord_123', mockControl);

        expect(observation.outcome).toBe('CONFIRMED');
        expect(observation.cancellationId).toBe('cancel_done_1');
        expect(observation.refundAmount).toBeUndefined();
        expect(observation.refundCurrency).toBeUndefined();
      });
    });
  });
});
