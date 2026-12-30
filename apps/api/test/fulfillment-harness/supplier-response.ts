import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { SupplierOrderSummary } from './simulator-types';
export type StartSupplierServerOptions = {
  runId: string;
  balanceAmount: string;
  balanceCurrency: string;
  initialQuote?: { amount: string; canRefresh: () => Promise<boolean> };
};
export type SupplierOffer = {
  id: string;
  data: Record<string, unknown>;
};
export type SupplierOrder = {
  summary: SupplierOrderSummary;
  data: Record<string, unknown>;
  bookingIntentId: string | null;
  userIds: string[];
};
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function requireRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function id(prefix: string): string {
  return prefix + randomUUID().replace(/-/g, '');
}

function airport(iataCode: string): Record<string, unknown> {
  return {
    id: 'arp_' + iataCode.toLowerCase(),
    type: 'airport',
    iata_code: iataCode,
    name: iataCode + ' International Airport',
    city_name: iataCode,
  };
}

export function offerFor(
  options: StartSupplierServerOptions,
  originCode: string,
  destinationCode: string,
  departureDate: string,
): SupplierOffer {
  const offerId = id('off_');
  const passengerId = id('pas_');
  const originAirport = airport(originCode);
  const destinationAirport = airport(destinationCode);
  const departureAt = departureDate + 'T12:00:00';
  const arrivalAt = departureDate + 'T20:00:00';
  const segment = {
    id: id('seg_'),
    departing_at: departureAt,
    arriving_at: arrivalAt,
    duration: 'PT8H',
    origin: originAirport,
    destination: destinationAirport,
    operating_carrier: { id: 'arl_test', name: 'Test Air', iata_code: 'TA' },
    marketing_carrier: { id: 'arl_test', name: 'Test Air', iata_code: 'TA' },
    marketing_carrier_flight_number: '100',
    aircraft: { id: 'arc_test', name: 'Airbus A320', iata_code: '320' },
    passengers: [{ passenger_id: passengerId, cabin_class: 'economy' }],
  };
  const slice = {
    id: id('sli_'),
    origin: originAirport,
    destination: destinationAirport,
    duration: 'PT8H',
    segments: [segment],
  };
  const data: Record<string, unknown> = {
    id: offerId,
    type: 'flight_offer',
    total_amount: options.initialQuote?.amount ?? options.balanceAmount,
    total_currency: options.balanceCurrency,
    base_amount: options.initialQuote?.amount ?? options.balanceAmount,
    base_currency: options.balanceCurrency,
    tax_amount: '0.00',
    tax_currency: options.balanceCurrency,
    expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    owner: { id: 'own_test', name: 'Test Air', iata_code: 'TA' },
    slices: [slice],
    passengers: [{ id: passengerId, type: 'adult' }],
    conditions: {
      refund_before_departure: {
        allowed: true,
        penalty_amount: '0.00',
        penalty_currency: options.balanceCurrency,
      },
      change_before_departure: {
        allowed: true,
        penalty_amount: '0.00',
        penalty_currency: options.balanceCurrency,
      },
    },
    available_services: [
      {
        id: 'svc_bag_1',
        type: 'baggage',
        passenger_ids: [passengerId],
        segment_ids: [segment.id],
        metadata: { type: 'checked', weight: 23, weight_unit: 'kg', maximum_quantity: 1 },
        total_amount: '0.00',
        total_currency: options.balanceCurrency,
        maximum_quantity: 1,
      },
    ],
  };
  return { id: offerId, data };
}

export async function respondToOffer(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  offers: Map<string, SupplierOffer>,
  options: StartSupplierServerOptions,
): Promise<boolean> {
  const seatMaps = request.method === 'GET' && url.pathname === '/air/seat_maps';
  const offerPath = /^\/air\/offers\/([^/]+)(\/actions\/price)?$/.exec(url.pathname);
  const repricing = request.method === 'POST' && Boolean(offerPath?.[2]);
  const lookup = request.method === 'GET' && offerPath && !offerPath[2];
  if (!seatMaps && !repricing && !lookup) return false;
  const id = seatMaps ? url.searchParams.get('offer_id') : decodeURIComponent(offerPath?.[1] ?? '');
  const offer = id && offers.get(id);
  if (!offer) {
    sendJson(response, 404, { errors: [{ title: 'Offer not found' }] });
  } else if (seatMaps) {
    sendJson(response, 200, { data: [] });
  } else if (repricing) {
    const body = readJsonRecord(await readBody(request));
    const services = requireRecord(body?.data)?.intended_services;
    if (!Array.isArray(services) || !validSelection(services)) {
      sendDuffelError(response, 400, 'invalid_service', 'Invalid service', 'invalid_request_error');
    } else {
      const service_lines = services.map(() => ({
        service_id: 'svc_bag_1',
        quantity: 1,
        total_amount: '0.00',
      }));
      sendJson(response, 200, responseData({ ...offer.data, service_lines }));
    }
  } else {
    // Only a fresh supplier GET can replace the price after the buyer's
    // checkout quote has been validated. Preserve the selected offer identity.
    if (await options.initialQuote?.canRefresh()) {
      offer.data.total_amount = options.balanceAmount;
      offer.data.base_amount = options.balanceAmount;
    }
    sendJson(response, 200, responseData(offer.data));
  }
  return true;
}

function validSelection(services: unknown[]): boolean {
  if (!services.length) return true;
  const service = requireRecord(services[0]);
  return services.length === 1 && service?.id === 'svc_bag_1' && service.quantity === 1;
}

export function prepareOrder(
  options: StartSupplierServerOptions,
  selectedOffer: SupplierOffer,
  data: Record<string, unknown>,
): SupplierOrder | undefined {
  if (
    data.services !== undefined &&
    (!Array.isArray(data.services) || !validSelection(data.services))
  )
    return;
  const services = readArray(data.services)
    .map((value) => requireRecord(value))
    .filter((value): value is Record<string, unknown> => value !== undefined);
  const serviceIds = services
    .map((service) => stringField(service, 'id'))
    .filter((serviceId): serviceId is string => serviceId !== undefined);
  const requestedMetadata = requireRecord(data.metadata);
  const orderMetadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(requestedMetadata ?? {})) {
    if (typeof value === 'string') orderMetadata[key] = value;
  }
  const bookingIntentId = orderMetadata.bookingIntentId ?? null;
  const userIds = readArray(data.users).filter(
    (value): value is string => typeof value === 'string',
  );

  const selectedOffers = readArray(data.selected_offers);
  if (selectedOffers.length !== 1 || selectedOffers[0] !== selectedOffer.id) return;
  const payments = readArray(data.payments);
  const payment = requireRecord(payments[0]);
  // Fault probes without a payment leg carry only a booking intent.
  if (orderMetadata.paymentId || data.payments !== undefined) {
    if (
      selectedOffer.data.total_amount !== options.balanceAmount ||
      payments.length !== 1 ||
      payment?.type !== 'balance' ||
      payment.amount !== options.balanceAmount ||
      payment.currency !== options.balanceCurrency
    )
      return;
  }
  const offered = readArray(selectedOffer.data.passengers);
  const requested = readArray(data.passengers);
  if (requested.length !== offered.length) return;
  const passengers: Record<string, unknown>[] = [];
  for (const [i, passenger] of requested.entries()) {
    const req = requireRecord(passenger),
      expected = requireRecord(offered[i]);
    if (!req || !expected || !req.given_name || !req.family_name || !req.born_on) return;
    if ((orderMetadata.paymentId || req.id !== undefined) && req.id !== expected.id) return;
    if (req.type !== undefined && req.type !== expected.type) return;
    passengers.push({
      id: expected.id,
      type: expected.type,
      given_name: req.given_name,
      family_name: req.family_name,
      born_on: req.born_on,
    });
  }
  const orderId = id('ord_');
  const createdAt = new Date().toISOString();
  const orderData: Record<string, unknown> = {
    id: orderId,
    booking_reference: 'TEST' + randomUUID().slice(0, 8).toUpperCase(),
    created_at: createdAt,
    live_mode: false,
    total_amount: options.balanceAmount,
    total_currency: options.balanceCurrency,
    base_amount: options.balanceAmount,
    base_currency: options.balanceCurrency,
    tax_amount: '0.00',
    tax_currency: options.balanceCurrency,
    payment_status: { awaiting_payment: false },
    supplier_account_id: 'acc_test_123',
    balance_payment_id: payment ? id('pay_') : undefined,
    owner: selectedOffer.data.owner ?? { id: 'own_test', name: 'Test Air', iata_code: 'TA' },
    metadata: orderMetadata,
    available_actions: ['cancel', 'change', 'update'],
    conditions: selectedOffer.data.conditions ?? {},
    airline_initiated_changes: [],
    synced_at: createdAt,
    selected_offers: selectedOffers,
    services,
    slices: selectedOffer.data.slices,
    passengers,
    cancelled_at: null,
    cancellation: null,
  };
  const summary: SupplierOrderSummary = {
    id: orderId,
    balanceAmount: options.balanceAmount,
    balanceCurrency: options.balanceCurrency,
    status: 'ACTIVE',
    serviceIds,
  };
  const order: SupplierOrder = { summary, data: orderData, bookingIntentId, userIds };
  return order;
}
export function matchingSupplierOrders(
  url: URL,
  orders: Map<string, SupplierOrder>,
): SupplierOrder[] {
  const bookingReference = url.searchParams.get('booking_reference');
  const passengerNames = url.searchParams
    .getAll('passenger_name[]')
    .map((name) => name.toLowerCase());
  const userId = url.searchParams.get('user_id');
  const awaitingPayment = url.searchParams.get('awaiting_payment');
  const matchingOrders = Array.from(orders.values()).filter((order) => {
    const offerId = url.searchParams.get('offer_id');
    if (offerId && !readArray(order.data.selected_offers).includes(offerId)) return false;
    if (bookingReference && order.data.booking_reference !== bookingReference) return false;
    if (userId && !order.userIds.includes(userId)) return false;
    if (awaitingPayment !== null) {
      const paymentStatus = requireRecord(order.data.payment_status);
      if (String(paymentStatus?.awaiting_payment) !== awaitingPayment) return false;
    }
    if (passengerNames.length > 0) {
      const passengers = readArray(order.data.passengers)
        .map((passenger) => requireRecord(passenger))
        .filter((passenger): passenger is Record<string, unknown> => passenger !== undefined);
      const matchesPassenger = passengers.some((passenger) => {
        const givenName = stringField(passenger, 'given_name')?.toLowerCase() ?? '';
        const familyName = stringField(passenger, 'family_name')?.toLowerCase() ?? '';
        const fullName = (givenName + ' ' + familyName).trim();
        return passengerNames.some(
          (name) =>
            givenName.includes(name) || familyName.includes(name) || fullName.includes(name),
        );
      });
      if (!matchesPassenger) return false;
    }
    return true;
  });
  return matchingOrders;
}
export function readOrderHistory(order: SupplierOrder, path: string): unknown[] {
  if (path === '/air/order_cancellations')
    return order.data.cancellation ? [order.data.cancellation] : [];
  if (!order.data.balance_payment_id) return [];
  return [
    {
      id: order.data.balance_payment_id,
      order_id: order.summary.id,
      type: 'balance',
      amount: order.summary.balanceAmount,
      currency: order.summary.balanceCurrency,
      status: order.summary.status === 'PROCESSING' ? 'pending' : 'succeeded',
      live_mode: false,
    },
  ];
}

export function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on('data', (chunk: Buffer | string) => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.length;
      if (bytes > 1024 * 1024) {
        reject(new Error('request body too large'));
        request.destroy();
        return;
      }
      chunks.push(value);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

export function readJsonRecord(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function responseData(data: Record<string, unknown>): Record<string, unknown> {
  return { data };
}

export function sendDuffelError(
  response: ServerResponse,
  status: number,
  code: string,
  title: string,
  type: string,
): void {
  sendJson(response, status, {
    meta: { status, request_id: id('req_') },
    errors: [
      {
        code,
        documentation_url: 'https://duffel.com/docs/api/overview/errors',
        message: title,
        title,
        type,
      },
    ],
  });
}
