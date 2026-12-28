import { GoneException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';

export function qualityProviders() {
  let mode = 'normal';
  const evidence = {
    orders: 0,
    payments: 0,
    lookups: 0,
    searches: 0,
    confirmations: 0,
    refunds: 0,
    refundEffects: 0,
    quotes: 0,
    lastRefundKey: '',
    lastRefundAmount: 0,
  };
  const refunds = new Map<string, { id: string; amount: number; payment_intent: string }>();
  const carrier = { name: 'Quality Airways', iata_code: 'T9' };
  const date = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  function offer(id: string, departure: string, amount: string) {
    return {
      id,
      expires_at: date(30) + 'T23:59:59.000Z',
      total_amount: amount,
      total_currency: 'USD',
      passengers: [{ id: 'pas_001', type: 'adult' }],
      slices: [
        {
          id: 'sli_001',
          duration: 'PT2H10M',
          segments: [
            {
              id: 'seg_001',
              departing_at: departure + 'T08:00:00.000Z',
              arriving_at: departure + 'T10:10:00.000Z',
              origin: {
                iata_code: 'SGN',
                city_name: 'Ho Chi Minh City',
                airport_name: 'Tan Son Nhat International Airport',
              },
              destination: {
                iata_code: 'HAN',
                city_name: 'Hanoi',
                airport_name: 'Noi Bai International Airport',
              },
              operating_carrier: carrier,
              marketing_carrier: carrier,
              marketing_carrier_flight_number: '093',
              passengers: [{ passenger_id: 'pas_001', cabin_class: 'economy', baggages: [] }],
            },
          ],
        },
      ],
    };
  }
  const departures = new Map<string, string>();
  const search = {
    async searchOffers(criteria: { departureDate: string }) {
      evidence.searches++;
      const id = 'off_' + randomUUID();
      departures.set(id, criteria.departureDate);
      return { id: 'orq_' + randomUUID(), offers: [offer(id, criteria.departureDate, '125.00')] };
    },
    async getOffer(id: string) {
      evidence.lookups++;
      const departure = departures.get(id);
      if (!departure || mode === 'expired') throw new GoneException('Offer expired');
      return offer(id, departure, mode === 'changed' ? '150.00' : '125.00');
    },
  };
  const order = {
    async createOrder() {
      evidence.orders++;
      throw Error('Order creation outside quality scope');
    },
    async retrieveOrder(id: string) {
      return { id, order_id: id, status: 'ACTIVE', cancelled_at: null, cancellation_id: null };
    },
    async createCancellationQuote(id: string) {
      evidence.quotes++;
      return {
        id: 'quote-' + id,
        order_id: id,
        refundable: true,
        refund_amount: '100.00',
        refund_currency: 'USD',
        non_refundable_ancillary_amount: '5.00',
        non_refundable_ancillary_currency: 'USD',
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      };
    },
    async confirmCancellationQuote(id: string) {
      evidence.confirmations++;
      return {
        id,
        order_id: id.replace(/^quote-/, ''),
        status: 'CONFIRMED',
        refundable: true,
        refund_amount: '100.00',
        refund_currency: 'USD',
        confirmed_at: new Date().toISOString(),
      };
    },
  };
  const rejectPayment = async () => {
    evidence.payments++;
    throw Error('Payment outside quality scope');
  };
  const stripe = {
    constructWebhookEvent(payload: string | Buffer, header: string, secret: string) {
      return Stripe.webhooks.constructEvent(payload, header, secret);
    },
    createPaymentIntent: rejectPayment,
    capturePaymentIntent: rejectPayment,
    retrievePaymentIntent: rejectPayment,
    cancelPaymentIntent: rejectPayment,
    createCustomer: rejectPayment,
    detachPaymentMethod: rejectPayment,
    async createRefund(payment: string, amount: number, _reason: string, key: string) {
      evidence.refunds++;
      evidence.lastRefundKey = key;
      evidence.lastRefundAmount = amount;
      if (!key || mode === 'failed') throw Error('Controlled refund refusal');
      const previous = refunds.get(key);
      if (previous) {
        if (previous.amount !== amount || previous.payment_intent !== payment)
          throw Error('Key conflict');
        return previous;
      }
      evidence.refundEffects++;
      const refund = {
        id: 're_' + randomUUID(),
        amount,
        payment_intent: payment,
        status: 'succeeded',
      };
      refunds.set(key, refund);
      return refund;
    },
  };
  return {
    evidence,
    search,
    stripe,
    order,
    setMode(value: unknown) {
      if (typeof value !== 'string' || !['normal', 'changed', 'expired', 'failed'].includes(value))
        return false;
      mode = value;
      return true;
    },
  };
}
