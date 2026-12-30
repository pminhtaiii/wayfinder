import {
  id,
  readBody,
  readJsonRecord,
  sendJson,
  responseData,
  sendDuffelError,
  readArray,
  stringField,
  requireRecord,
  offerFor,
  respondToOffer,
  matchingSupplierOrders,
  prepareOrder,
  readOrderHistory,
  type SupplierOrder,
  type SupplierOffer,
  type StartSupplierServerOptions,
} from './supplier-response';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { assertSupportedFaultSelection } from './scenarios';
import type {
  ProviderOperationPurpose,
  SimulatorFaultSelection,
  SupplierLedgerSummary,
  SupplierSimulator,
} from './simulator-types';

type CancellationQuote = {
  id: string;
  orderId: string;
};
type HeldResponse = {
  bookingIntentId: string;
  release: () => void;
  cancel: () => void;
};
type ResponseWaiter = {
  resolve: (responseId: string) => void;
  reject: (error: Error) => void;
};

export async function startSupplierServer(
  options: StartSupplierServerOptions,
): Promise<SupplierSimulator> {
  const runId = options.runId.trim();
  if (!runId) throw new Error('simulator run ID is required');
  if (!/^\d+(\.\d{1,2})?$/.test(options.balanceAmount)) {
    throw new Error('supplier balance amount is invalid');
  }
  if (!/^[A-Z]{3}$/.test(options.balanceCurrency)) {
    throw new Error('supplier balance currency is invalid');
  }

  const applicationCredential = 'duffel_test_sim_' + randomUUID().replace(/-/g, '');
  const offers = new Map<string, SupplierOffer>();
  const orders = new Map<string, SupplierOrder>();
  const cancellations = new Map<string, CancellationQuote>();
  const faults: SimulatorFaultSelection[] = [];
  const heldResponses = new Map<string, HeldResponse>();
  const responseWaiters = new Map<string, ResponseWaiter[]>();
  let requestsReceived = 0;
  let sideEffectCount = 0;
  let closed = false;

  function assertRun(requestedRunId: string): void {
    if (requestedRunId !== runId) throw new Error('simulator run mismatch');
    if (closed) throw new Error('simulator is closed');
  }

  function consumeFault(
    purpose: ProviderOperationPurpose,
    bookingIntentId: string | null,
    outcomes?: readonly SimulatorFaultSelection['outcome'][],
  ): SimulatorFaultSelection | undefined {
    if (!bookingIntentId) return undefined;
    const index = faults.findIndex(
      (fault) =>
        fault.purpose === purpose &&
        fault.bookingIntentId === bookingIntentId &&
        (!outcomes || outcomes.includes(fault.outcome)),
    );
    if (index < 0) return undefined;
    const selected = faults[index];
    if (!selected) return undefined;
    faults.splice(index, 1);
    return selected;
  }

  function consumeListFault(candidates: SupplierOrder[]): SimulatorFaultSelection | undefined {
    const outcomes: readonly SimulatorFaultSelection['outcome'][] = [
      'UNAVAILABLE',
      'RATE_LIMITED',
      'ZERO_CANDIDATES',
      'MULTIPLE_CANDIDATES',
      'UNLINKED_CANDIDATE',
    ];
    const index = faults.findIndex(
      (fault) =>
        fault.purpose === 'RECONCILE' &&
        outcomes.includes(fault.outcome) &&
        candidates.some((order) => order.bookingIntentId === fault.bookingIntentId),
    );
    if (index < 0) return undefined;
    const selected = faults[index];
    if (!selected) return undefined;
    faults.splice(index, 1);
    return selected;
  }

  function notifyHeldResponse(responseId: string, bookingIntentId: string): void {
    const waiters = responseWaiters.get(bookingIntentId);
    const waiter = waiters?.shift();
    if (!waiter) return;
    if (waiters?.length === 0) responseWaiters.delete(bookingIntentId);
    waiter.resolve(responseId);
  }

  async function respondOrHold(
    response: ServerResponse,
    status: number,
    body: unknown,
    fault: SimulatorFaultSelection | undefined,
  ): Promise<void> {
    if (fault?.outcome !== 'HELD_LATE_RESPONSE') {
      sendJson(response, status, body);
      return;
    }

    const responseId = id('resp_');
    let finishGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finishGate = resolve;
    });
    const held: HeldResponse = {
      bookingIntentId: fault.bookingIntentId,
      release: () => {
        sendJson(response, status, body);
        finishGate();
      },
      cancel: () => {
        if (!response.destroyed) response.destroy();
        finishGate();
      },
    };
    heldResponses.set(responseId, held);
    notifyHeldResponse(responseId, fault.bookingIntentId);
    await gate;
    heldResponses.delete(responseId);
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (!path.startsWith('/air/')) {
      sendJson(response, 404, { errors: [{ title: 'Not found' }] });
      return;
    }

    requestsReceived += 1;
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string' || authorization !== 'Bearer ' + applicationCredential) {
      sendJson(response, 401, { errors: [{ title: 'Unauthenticated' }] });
      return;
    }

    if (request.method === 'POST' && path === '/air/offer_requests') {
      const body = readJsonRecord(await readBody(request));
      const data = requireRecord(body?.data);
      const firstSlice = requireRecord(readArray(data?.slices)[0]);
      const originCode = stringField(firstSlice ?? {}, 'origin') ?? 'SFO';
      const destinationCode = stringField(firstSlice ?? {}, 'destination') ?? 'JFK';
      const departureDate = stringField(firstSlice ?? {}, 'departure_date') ?? '2027-04-15';
      const offer = offerFor(options, originCode, destinationCode, departureDate);
      offers.set(offer.id, offer);
      sideEffectCount += 1;
      const offerRequest = {
        id: id('orq_'),
        type: 'offer_request',
        created_at: new Date().toISOString(),
        live_mode: false,
        slices: data?.slices ?? [],
        passengers: data?.passengers ?? [],
        offers: [offer.data],
      };
      sendJson(response, 200, responseData(offerRequest));
      return;
    }

    if (await respondToOffer(request, response, url, offers, options)) return;

    if (request.method === 'POST' && path === '/air/orders') {
      const body = readJsonRecord(await readBody(request));
      const data = requireRecord(body?.data);
      const selectedOffers = readArray(data?.selected_offers).filter(
        (value): value is string => typeof value === 'string',
      );
      const selectedOfferId = selectedOffers[0];
      const selectedOffer = selectedOfferId ? offers.get(selectedOfferId) : undefined;
      if (!data || !selectedOffer) {
        sendJson(response, 422, { errors: [{ title: 'Selected offer not found' }] });
        return;
      }

      const order = prepareOrder(options, selectedOffer, data);
      if (!order) {
        sendJson(response, 422, { errors: [{ title: 'Invalid order request' }] });
        return;
      }
      const orderId = order.summary.id;
      const orderData = order.data;
      const fault = consumeFault('ORDER_CREATE', order.bookingIntentId);
      if (fault?.outcome === 'PROCESSING') {
        order.summary.status = 'PROCESSING';
        orderData.payment_status = { awaiting_payment: true };
      }
      if (fault?.outcome === 'DEFINITIVE_REJECTION') {
        sendDuffelError(
          response,
          422,
          'invalid_order',
          'Order creation was rejected',
          'invalid_request_error',
        );
        return;
      }
      if (fault?.outcome === 'NO_CREATE_LOST_RESPONSE') {
        response.destroy();
        return;
      }

      orders.set(orderId, order);
      sideEffectCount += 1;
      if (fault?.outcome === 'CREATE_COMMITTED_LOST_RESPONSE') {
        response.destroy();
        return;
      }
      if (fault?.outcome === 'PROCESSING') {
        sendJson(response, 202, { meta: { status: 202 } });
        return;
      }
      await respondOrHold(response, 200, responseData(orderData), fault);
      return;
    }

    if (request.method === 'GET' && path === '/air/orders') {
      const matchingOrders = matchingSupplierOrders(url, orders);
      const fault = consumeListFault(matchingOrders);
      if (fault?.outcome === 'UNAVAILABLE') {
        sendDuffelError(
          response,
          503,
          'provider_unavailable',
          'Provider temporarily unavailable',
          'server_error',
        );
        return;
      }
      if (fault?.outcome === 'RATE_LIMITED') {
        response.setHeader('Retry-After', '1');
        sendDuffelError(
          response,
          429,
          'rate_limited',
          'Provider rate limit exceeded',
          'rate_limit_error',
        );
        return;
      }

      let candidateData = matchingOrders.map((order) => order.data);
      if (fault?.outcome === 'ZERO_CANDIDATES') {
        candidateData = [];
      } else if (fault?.outcome === 'MULTIPLE_CANDIDATES') {
        const first = matchingOrders.find(
          (order) => order.bookingIntentId === fault.bookingIntentId,
        );
        if (first) {
          const metadata = requireRecord(first.data.metadata) ?? {};
          candidateData = [
            first.data,
            {
              ...first.data,
              id: id('ord_'),
              booking_reference: 'TEST' + randomUUID().slice(0, 8).toUpperCase(),
              metadata: { ...metadata },
            },
          ];
        }
      } else if (fault?.outcome === 'UNLINKED_CANDIDATE') {
        const first = matchingOrders.find(
          (order) => order.bookingIntentId === fault.bookingIntentId,
        );
        if (first) {
          const metadata = requireRecord(first.data.metadata) ?? {};
          candidateData = [
            {
              ...first.data,
              metadata: { ...metadata, bookingIntentId: 'unlinked-candidate-fixture' },
            },
          ];
        }
      }

      const requestedLimit = Number(url.searchParams.get('limit') ?? '50');
      const limit =
        Number.isInteger(requestedLimit) && requestedLimit > 0 && requestedLimit <= 200
          ? requestedLimit
          : 50;
      const after = url.searchParams.get('after');
      const before = url.searchParams.get('before');
      let startIndex = 0;
      let endIndex = candidateData.length;
      if (after) {
        const cursorIndex = candidateData.findIndex(
          (candidate) => stringField(candidate, 'id') === after,
        );
        if (cursorIndex >= 0) startIndex = cursorIndex + 1;
      }
      if (before) {
        const cursorIndex = candidateData.findIndex(
          (candidate) => stringField(candidate, 'id') === before,
        );
        if (cursorIndex >= 0) endIndex = cursorIndex;
      }
      const window = candidateData.slice(startIndex, endIndex);
      const page = window.slice(0, limit);
      const last = page[page.length - 1];
      const hasMore = window.length > page.length;
      sendJson(response, 200, {
        data: page,
        meta: {
          limit,
          after: hasMore && last ? (stringField(last, 'id') ?? null) : null,
          ...(before ? { before } : {}),
        },
      });
      return;
    }

    if (
      request.method === 'GET' &&
      (path === '/air/payments' || path === '/air/order_cancellations')
    ) {
      const target = orders.get(url.searchParams.get('order_id') ?? '');
      const data = target ? readOrderHistory(target, path) : [];
      sendJson(response, 200, { data, meta: { after: null } });
      return;
    }
    const orderPath = /^\/air\/orders\/([^/]+)$/.exec(path);
    if (request.method === 'GET' && orderPath?.[1]) {
      const order = orders.get(decodeURIComponent(orderPath[1]));
      if (!order) {
        sendJson(response, 404, { errors: [{ title: 'Order not found' }] });
        return;
      }
      const fault = consumeFault('RECONCILE', order.bookingIntentId, [
        'PROCESSING',
        'UNAVAILABLE',
        'RATE_LIMITED',
      ]);
      if (fault?.outcome === 'UNAVAILABLE') {
        sendDuffelError(
          response,
          503,
          'provider_unavailable',
          'Provider temporarily unavailable',
          'server_error',
        );
      } else if (fault?.outcome === 'RATE_LIMITED') {
        response.setHeader('Retry-After', '1');
        sendDuffelError(
          response,
          429,
          'rate_limited',
          'Provider rate limit exceeded',
          'rate_limit_error',
        );
      } else if (fault?.outcome === 'PROCESSING') {
        // A one-shot read fault must not change the order or its payment ledger.
        sendJson(response, 200, responseData({
          ...order.data,
          payment_status: { awaiting_payment: true },
        }));
      } else {
        sendJson(response, 200, responseData(order.data));
      }
      return;
    }

    if (request.method === 'POST' && path === '/air/order_cancellations') {
      const body = readJsonRecord(await readBody(request));
      const data = requireRecord(body?.data);
      const orderId = stringField(data ?? {}, 'order_id');
      const order = orderId ? orders.get(orderId) : undefined;
      if (!order) {
        sendJson(response, 404, { errors: [{ title: 'Order not found' }] });
        return;
      }
      const cancellationId = id('can_');
      cancellations.set(cancellationId, { id: cancellationId, orderId: order.summary.id });
      sendJson(
        response,
        200,
        responseData({
          id: cancellationId,
          order_id: orderId,
          refund_amount: options.balanceAmount,
          refund_currency: options.balanceCurrency,
          refundable: true,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }),
      );
      return;
    }

    const confirmCancellationPath = /^\/air\/order_cancellations\/([^/]+)\/actions\/confirm$/.exec(
      path,
    );
    if (request.method === 'POST' && confirmCancellationPath?.[1]) {
      const cancellation = cancellations.get(decodeURIComponent(confirmCancellationPath[1]));
      const order = cancellation ? orders.get(cancellation.orderId) : undefined;
      if (!cancellation || !order) {
        sendJson(response, 404, { errors: [{ title: 'Cancellation not found' }] });
        return;
      }
      const fault = consumeFault('ORDER_CANCEL', order.bookingIntentId);
      if (fault?.outcome === 'DEFINITIVE_REJECTION') {
        sendDuffelError(
          response,
          422,
          'cancellation_rejected',
          'Order cancellation was rejected',
          'invalid_request_error',
        );
        return;
      }
      if (fault?.outcome === 'UNAVAILABLE') {
        sendDuffelError(
          response,
          503,
          'provider_unavailable',
          'Provider temporarily unavailable',
          'server_error',
        );
        return;
      }
      if (fault?.outcome === 'PROCESSING') {
        order.summary.status = 'CANCELLATION_PENDING';
        sideEffectCount += 1;
        sendDuffelError(
          response,
          503,
          'cancellation_processing',
          'Order cancellation is still processing',
          'server_error',
        );
        return;
      }

      const confirmedAt = new Date().toISOString();
      order.summary.status = 'CANCELLED';
      order.data.cancelled_at = confirmedAt;
      order.data.cancellation = {
        id: cancellation.id,
        created_at: confirmedAt,
        confirmed_at: confirmedAt,
        expires_at: confirmedAt,
        live_mode: false,
        order_id: cancellation.orderId,
        refund_amount: options.balanceAmount,
        refund_currency: options.balanceCurrency,
      };
      sideEffectCount += 1;
      await respondOrHold(
        response,
        200,
        responseData({
          id: cancellation.id,
          created_at: confirmedAt,
          confirmed_at: confirmedAt,
          expires_at: confirmedAt,
          live_mode: false,
          order_id: cancellation.orderId,
          refund_amount: options.balanceAmount,
          refund_currency: options.balanceCurrency,
        }),
        fault,
      );
      return;
    }

    sendJson(response, 404, { errors: [{ title: 'Not found' }] });
  }

  const server: Server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (response.headersSent) {
        if (!response.destroyed) response.destroy();
      } else {
        sendJson(response, 500, { errors: [{ title: 'Simulator request failed' }] });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('simulator failed to bind a TCP port');
  }
  const origin = 'http://127.0.0.1:' + address.port;

  const simulator: SupplierSimulator = {
    runId,
    origin,
    applicationCredential,
    inspect: async (requestedRunId: string): Promise<SupplierLedgerSummary> => {
      assertRun(requestedRunId);
      return {
        provider: 'DUFFEL',
        orders: Array.from(orders.values(), (order) => ({
          ...order.summary,
          serviceIds: [...order.summary.serviceIds],
        })),
        requestsReceived,
        sideEffectCount,
        pendingEventIds: [],
        pendingResponseIds: Array.from(heldResponses.keys()),
      };
    },
    clearDiscoveryFault: async (requestedRunId: string, bookingIntentId: string) => {
      assertRun(requestedRunId);
      for (let index = faults.length - 1; index >= 0; index--) {
        const fault = faults[index];
        if (
          fault.bookingIntentId === bookingIntentId &&
          fault.purpose === 'RECONCILE' &&
          fault.outcome === 'ZERO_CANDIDATES'
        ) {
          faults.splice(index, 1);
        }
      }
    },
    selectFault: async (requestedRunId: string, input: SimulatorFaultSelection): Promise<void> => {
      assertRun(requestedRunId);
      if (input.provider !== 'DUFFEL') throw new Error('fault provider does not match simulator');
      assertSupportedFaultSelection(input);
      faults.push({ ...input });
    },
    waitForHeldResponse: async (
      requestedRunId: string,
      bookingIntentId: string,
    ): Promise<string> => {
      assertRun(requestedRunId);
      for (const [responseId, held] of heldResponses) {
        if (held.bookingIntentId === bookingIntentId) return responseId;
      }
      return new Promise<string>((resolve, reject) => {
        const waiters = responseWaiters.get(bookingIntentId) ?? [];
        waiters.push({ resolve, reject });
        responseWaiters.set(bookingIntentId, waiters);
      });
    },
    releaseResponse: async (requestedRunId: string, responseId: string): Promise<void> => {
      assertRun(requestedRunId);
      const held = heldResponses.get(responseId);
      if (!held) throw new Error('held response was not found');
      heldResponses.delete(responseId);
      held.release();
    },
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      for (const [responseId, held] of heldResponses) {
        heldResponses.delete(responseId);
        held.cancel();
      }
      for (const waiters of responseWaiters.values()) {
        for (const waiter of waiters) waiter.reject(new Error('simulator closed'));
      }
      responseWaiters.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error?: Error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };

  return simulator;
}
