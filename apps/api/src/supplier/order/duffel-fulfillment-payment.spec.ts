import {
  transport,
  adapter,
  mockControl,
} from '../../../test/fulfillment-harness/duffel-fulfillment-harness';

describe('DuffelFulfillmentAdapter', () => {
  describe('observeOrderPayment', () => {
    it('observes succeeded Balance payment as CONFIRMED with amount and currency', async (): Promise<void> => {
      transport.fetchCalls = [];
      jest
        .spyOn(global, 'fetch')
        .mockImplementationOnce(
          async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            transport.fetchCalls.push({ input, init });
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 'pay_duffel_1',
                    order_id: 'ord_123',
                    type: 'balance',
                    amount: '160.00',
                    currency: 'GBP',
                    status: 'succeeded',
                  },
                ],
                meta: { after: null },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          },
        );

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('CONFIRMED');
      expect(observation.paidFromBalance).toBe(true);
      expect(observation.amount).toBe(160);
      expect(observation.currency).toBe('GBP');
      expect(observation.linkage.knownOrderMatched).toBe(true);
      expect(String(transport.fetchCalls[0]?.input)).toContain('/air/payments?order_id=ord_123');
    });

    it('observes pending payment as NONFINAL', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pay_duffel_2',
                order_id: 'ord_123',
                type: 'balance',
                amount: '160.00',
                currency: 'GBP',
                status: 'pending',
              },
            ],
            meta: { after: null },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('NONFINAL');
      expect(observation.rawStatus).toBe('pending');
    });

    it('observes failed payment as DEFINITIVE_FAILURE', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pay_duffel_3',
                order_id: 'ord_123',
                type: 'balance',
                status: 'failed',
              },
            ],
            meta: { after: null },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('DEFINITIVE_FAILURE');
    });

    it('observes empty or unavailable payments as UNRESOLVED without fabricating balance amount', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(JSON.stringify({ data: [], meta: { after: null } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.paidFromBalance).toBe(false);
      expect(observation.amount).toBeUndefined();
    });

    it('rejects non-decimal amount 0x20 and returns UNRESOLVED while preserving live_mode environment', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pay_hex_1',
                order_id: 'ord_123',
                status: 'succeeded',
                type: 'balance',
                amount: '0x20',
                currency: 'GBP',
                live_mode: true,
              },
            ],
            meta: { after: null },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.amount).toBeUndefined();
    });

    it('returns UNRESOLVED for failed payments when pagination is incomplete due to repeated cursor', async (): Promise<void> => {
      jest
        .spyOn(global, 'fetch')
        .mockImplementationOnce(async (): Promise<Response> => {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'pay_fail_1',
                  order_id: 'ord_123',
                  status: 'failed',
                  type: 'balance',
                },
              ],
              meta: { after: 'repeated_cursor' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        })
        .mockImplementationOnce(async (): Promise<Response> => {
          return new Response(
            JSON.stringify({
              data: [],
              meta: { after: 'repeated_cursor' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);

      expect(observation.outcome).toBe('UNRESOLVED');
    });

    it('stays UNRESOLVED when payment pagination has nonstring cursor even with failed rows, preserving decimal and live_mode', async (): Promise<void> => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async (): Promise<Response> => {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pay_fail_malformed_cursor',
                order_id: 'ord_123',
                status: 'failed',
                type: 'balance',
                amount: '120.00',
                currency: 'GBP',
                live_mode: true,
              },
            ],
            meta: { after: 123 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const observation = await adapter.observeOrderPayment('ord_123', mockControl);
      expect(observation.outcome).toBe('UNRESOLVED');
      expect(observation.amount).toBe(120);
      expect(observation.currency).toBe('GBP');
      expect(observation.linkage.observedSupplierEnvironment).toBe('production');
    });
  });
});
