import { startSupplierServer } from './supplier-server';
import { AncillaryNormalizer } from '@/supplier/ancillary/ancillary.normalizer';
import { validateAncillarySelection } from '@/ancillaries/ancillary-selection.validator';
import { calculateAncillaryTotals } from '@/ancillaries/ancillary-pricing';

describe('controlled supplier payment and passenger evidence', () => {
  it('accepts only the fresh Balance amount after checkout authorization', async () => {
    const runId = 'fresh-balance';
    let authorized = false;
    const supplier = await startSupplierServer({
      runId,
      balanceAmount: '987.65',
      balanceCurrency: 'EUR',
      initialQuote: { amount: '999.00', canRefresh: async () => authorized },
    });
    try {
      const headers = {
        Authorization: 'Bearer ' + supplier.applicationCredential,
        'Content-Type': 'application/json',
      };
      const post = (path: string, data: unknown) =>
        fetch(supplier.origin + path, { method: 'POST', headers, body: JSON.stringify({ data }) });
      const search = await post('/air/offer_requests', { passengers: [{ type: 'adult' }] });
      const offer = (await search.json()).data.offers[0];
      expect(offer.total_amount).toBe('999.00');
      const path = '/air/offers/' + offer.id;
      const lookup = async () =>
        (await (await fetch(supplier.origin + path, { headers })).json()).data;
      const services = [{ id: 'svc_bag_1', quantity: 1 }];
      expect((await lookup()).total_amount).toBe('999.00');
      const price = await post(path + '/actions/price', { intended_services: services });
      expect((await price.json()).data.total_amount).toBe('999.00');
      const order = (amount: string) =>
        post('/air/orders', {
          selected_offers: [offer.id],
          services,
          passengers: [
            {
              id: offer.passengers[0].id,
              given_name: 'Test',
              family_name: 'Traveler',
              born_on: '1990-01-01',
            },
          ],
          metadata: { bookingIntentId: 'test-intent', paymentId: 'test-payment' },
          payments: [{ type: 'balance', amount, currency: 'EUR' }],
        });
      authorized = true;
      expect((await order('987.65')).status).toBe(422);
      expect(await lookup()).toMatchObject({ total_amount: '987.65', total_currency: 'EUR' });
      expect((await order('999.00')).status).toBe(422);
      expect((await supplier.inspect(runId)).orders).toHaveLength(0);
      const accepted = await order('987.65');
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).data.total_amount).toBe('987.65');
      expect((await supplier.inspect(runId)).orders).toMatchObject([{ balanceAmount: '987.65' }]);
    } finally {
      await supplier.close();
    }
  });

  it('only records a booking after validating the offered passenger and balance', async () => {
    const runId = 'controlled-supplier-response';
    const supplier = await startSupplierServer({
      runId,
      balanceAmount: '137.25',
      balanceCurrency: 'EUR',
    });
    try {
      const headers = {
        Authorization: 'Bearer ' + supplier.applicationCredential,
        'Content-Type': 'application/json',
      };
      const post = (path: string, data: unknown): Promise<Response> =>
        fetch(supplier.origin + path, { method: 'POST', headers, body: JSON.stringify({ data }) });
      const search = await post('/air/offer_requests', {
        slices: [{ origin: 'SFO', destination: 'JFK', departure_date: '2028-04-15' }],
        passengers: [{ type: 'adult' }],
      });
      expect(search.status).toBe(200);
      const afterSearch = await supplier.inspect(runId);
      expect(afterSearch.orders).toHaveLength(0);
      const searchBody = await search.json();
      const offer = searchBody.data.offers[0];
      const seatMaps = await fetch(supplier.origin + '/air/seat_maps?offer_id=' + offer.id, {
        headers,
      });
      expect(seatMaps.status).toBe(200);
      const normalizer = new AncillaryNormalizer();
      const catalog = normalizer.normalizeCatalog((await seatMaps.json()).data, offer);
      const selected = validateAncillarySelection({
        catalog,
        seats: [],
        expectedCurrency: 'EUR',
        passengers: [
          {
            intentPassengerId: 'local',
            supplierPassengerId: offer.passengers[0].id,
            displayName: 'Test',
            type: 'ADULT',
            seatEligible: true,
          },
        ],
        baggage: [{ intentPassengerId: 'local', serviceId: 'svc_bag_1', quantity: 1 }],
      });
      expect(selected.baggage).toMatchObject([
        {
          amount: '0.00',
          currency: 'EUR',
          type: 'checked',
          weightValue: 23,
          segmentIds: [offer.slices[0].segments[0].id],
        },
      ]);
      const totals = calculateAncillaryTotals({
        ...selected,
        currency: 'EUR',
        baseAmount: '137.25',
      });
      expect(totals.estimatedGrandTotal).toBe('137.25');
      const pricePath = '/air/offers/' + offer.id + '/actions/price';
      const services = [{ id: 'svc_bag_1', quantity: 1 }];
      const priced = await post(pricePath, { intended_services: services });
      expect(priced.status).toBe(200);
      expect(normalizer.normalizeRepricedOffer((await priced.json()).data, services)).toMatchObject(
        {
          totalAmount: '137.25',
          currency: 'EUR',
          serviceLines: [{ serviceId: 'svc_bag_1', quantity: 1 }],
        },
      );
      const invalidBag = await post(pricePath, {
        intended_services: [{ id: 'svc_bag_1', quantity: 2 }],
      });
      expect(invalidBag.status).toBe(400);
      const passenger = {
        id: offer.passengers[0].id,
        given_name: 'Test',
        family_name: 'Traveler',
        born_on: '1990-01-01',
      };
      const balance = { type: 'balance', amount: '137.25', currency: 'EUR' };
      const request = {
        selected_offers: [offer.id],
        services,
        passengers: [passenger],
        metadata: { bookingIntentId: 'test-intent', paymentId: 'test-payment' },
        payments: [balance],
      };
      for (const invalid of [
        { payments: [] },
        { payments: [{ ...balance, amount: '1.00' }] },
        { payments: [{ ...balance, currency: 'USD' }] },
        { passengers: [{ ...passenger, id: 'unrelated' }] },
      ]) {
        const response = await post('/air/orders', { ...request, ...invalid });
        expect(response.status).toBe(422);
      }
      const afterRejections = await supplier.inspect(runId);
      expect(afterRejections.orders).toHaveLength(0);
      expect(afterRejections.sideEffectCount).toBe(afterSearch.sideEffectCount);
      const response = await post('/air/orders', request);
      expect(response.status).toBe(200);
      const order = (await response.json()).data;
      expect(order).toMatchObject({
        passengers: [{ ...passenger, type: 'adult' }],
        metadata: request.metadata,
        live_mode: false,
        supplier_account_id: 'acc_test_123',
        selected_offers: [offer.id],
      });
      const payments = await fetch(supplier.origin + '/air/payments?order_id=' + order.id, {
        headers,
      });
      expect(await payments.json()).toMatchObject({
        data: [{ ...balance, order_id: order.id, status: 'succeeded' }],
        meta: { after: null },
      });
      const afterSuccess = await supplier.inspect(runId);
      expect(afterSuccess.orders).toHaveLength(1);
      expect(afterSuccess.sideEffectCount).toBe(afterSearch.sideEffectCount + 1);
    } finally {
      await supplier.close();
    }
  });
});
