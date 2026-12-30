import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  sendJson,
  stripeError,
  parseMetadata,
  customerEndpoint,
  fingerprintOf,
  browserCommand,
  intentResponse,
  readBody,
  type StripeIntent,
} from './stripe-browser';
import { assertSupportedFaultSelection } from './scenarios';
import type {
  ProviderOperationPurpose,
  SignedWebhookFixture,
  SimulatorFaultSelection,
  StripeLedgerSummary,
  StripeSimulator,
} from './simulator-types';

type StartStripeServerOptions = { runId: string };
type IdempotentCreate = { fingerprint: string; intentId: string };
type HeldResponse = {
  bookingIntentId: string;
  release: () => void;
  cancel: () => void;
};
type ResponseWaiter = {
  resolve: (responseId: string) => void;
  reject: (error: Error) => void;
};
type StripeEventRecord = SignedWebhookFixture;

function id(prefix: string): string {
  return prefix + randomUUID().replace(/-/g, '');
}

export async function startStripeServer(
  options: StartStripeServerOptions,
): Promise<StripeSimulator> {
  const runId = options.runId.trim();
  if (!runId) throw new Error('simulator run ID is required');

  const applicationCredential = 'sk_test_sim_' + randomUUID().replace(/-/g, '');
  const publishableKey = 'pk_test_sim_' + randomUUID().replace(/-/g, '');
  const webhookSecret = 'whsec_test_sim_' + randomUUID().replace(/-/g, '');
  const customer = customerEndpoint();
  const intents = new Map<string, StripeIntent>();
  let elapsed = 0;
  const refunds = new Map<
    string,
    { id: string; paymentIntentId: string; amount: number; status: string }
  >();
  const idempotency = new Map<string, IdempotentCreate>();
  const faults: SimulatorFaultSelection[] = [];
  const heldResponses = new Map<string, HeldResponse>();
  const responseWaiters = new Map<string, ResponseWaiter[]>();
  const events = new Map<string, StripeEventRecord>();
  let requestsReceived = 0;
  // Stripe retries the first connection reset even with maxNetworkRetries=0.
  // Lose both responses for the same keyed write, never its subsequent reads.
  const disconnectedWrites = new Set<string>();
  let captureRequests = 0;
  let sideEffectCount = 0;
  let origin = '';
  let closed = false;

  function assertRun(requestedRunId: string): void {
    if (requestedRunId !== runId) throw new Error('simulator run mismatch');
    if (closed) throw new Error('simulator is closed');
  }

  function consumeFault(
    purpose: ProviderOperationPurpose,
    bookingIntentId: string | null,
  ): SimulatorFaultSelection | undefined {
    if (!bookingIntentId) return undefined;
    const index = faults.findIndex(
      (fault) => fault.purpose === purpose && fault.bookingIntentId === bookingIntentId,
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

  function recordEvent(
    eventType: string,
    intent: StripeIntent,
    object = intentResponse(intent, 'event'),
  ): void {
    const eventId = id('evt_');
    const timestamp = Math.floor(Date.now() / 1000);
    const eventBody = JSON.stringify({
      id: eventId,
      object: 'event',
      api_version: '2026-05-27.dahlia',
      created: timestamp,
      data: { object },
      livemode: false,
      pending_webhooks: 1,
      type: eventType,
    });
    const digest = createHmac('sha256', webhookSecret)
      .update(timestamp + '.' + eventBody)
      .digest('hex');
    events.set(eventId, {
      eventId,
      body: eventBody,
      signature: 't=' + timestamp + ',v1=' + digest,
    });
  }

  function findIntent(intentId: string, response: ServerResponse): StripeIntent | undefined {
    const intent = intents.get(intentId);
    if (!intent) {
      stripeError(
        response,
        404,
        'invalid_request_error',
        'No such payment_intent: ' + intentId,
        'resource_missing',
      );
    }
    return intent;
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    let path = url.pathname.replace(/\/+$/, '') || '/';
    if (!path.startsWith('/v1/')) {
      stripeError(response, 404, 'invalid_request_error', 'Unrecognized request URL');
      return;
    }

    requestsReceived += 1;
    const server = request.headers.authorization === 'Bearer ' + applicationCredential;
    const browser = server
      ? null
      : await browserCommand(request, response, path, publishableKey, intents);
    if (!server && !browser) {
      if (!response.writableEnded)
        stripeError(response, 401, 'authentication_error', 'Invalid credentials');
      return;
    }
    const audience = browser ? 'browser' : 'server';
    if (browser) path = browser.path;

    function outageKey(form: URLSearchParams) {
      const key = request.headers['idempotency-key'];
      return server && typeof key === 'string' && key
        ? JSON.stringify([path, key, fingerprintOf(form)])
        : null;
    }
    function disconnect(form: URLSearchParams) {
      const key = outageKey(form);
      if (key) disconnectedWrites.add(key);
      response.destroy();
    }
    function lostRetry(form: URLSearchParams) {
      const key = outageKey(form);
      if (!key || !disconnectedWrites.delete(key)) return false;
      response.destroy();
      return true;
    }

    if (server && request.method === 'POST' && path === '/v1/customers') {
      const created = await customer(request, response);
      sideEffectCount += created;
      return;
    }
    if (request.method === 'POST' && path === '/v1/payment_intents') {
      const body = await readBody(request);
      const form = new URLSearchParams(body);
      if (lostRetry(form)) return;
      const amount = Number(form.get('amount'));
      const currency = form.get('currency')?.toLowerCase();
      const captureMethod = form.get('capture_method') ?? 'automatic';
      if (!Number.isInteger(amount) || amount < 1 || !currency) {
        stripeError(response, 400, 'invalid_request_error', 'Invalid payment intent parameters');
        return;
      }
      if (captureMethod !== 'manual') {
        stripeError(response, 400, 'invalid_request_error', 'Only manual capture is supported');
        return;
      }

      const fingerprint = fingerprintOf(form);
      const idempotencyKey = request.headers['idempotency-key'];
      const key = typeof idempotencyKey === 'string' ? idempotencyKey : undefined;
      const existing = key ? idempotency.get(key) : undefined;
      if (existing && existing.fingerprint !== fingerprint) {
        stripeError(
          response,
          400,
          'idempotency_error',
          'Idempotency key reused with different parameters',
        );
        return;
      }

      const metadata = parseMetadata(form);
      const bookingIntentId = metadata.bookingIntentId ?? null;
      const fault = consumeFault('PAYMENT_INTENT_CREATE', bookingIntentId);
      if (fault?.outcome === 'DEFINITIVE_REJECTION') {
        stripeError(response, 402, 'card_error', 'Payment method was declined', 'card_declined');
        return;
      }
      if (fault?.outcome === 'NO_CREATE_LOST_RESPONSE') {
        disconnect(form);
        return;
      }

      let intent = existing ? intents.get(existing.intentId) : undefined;
      if (!intent) {
        const paymentMethod = form.get('payment_method');
        const intentId = id('pi_');
        intent = {
          id: intentId,
          secret: id(intentId + '_secret_'),
          customer: form.get('customer'),
          amount,
          currency,
          capture_method: 'manual',
          amount_capturable: 0,
          amount_received: 0,
          status:
            fault?.outcome === 'PROCESSING'
              ? 'processing'
              : paymentMethod
                ? 'requires_confirmation'
                : 'requires_payment_method',
          payment_method: paymentMethod,
          metadata,
          created: Math.floor(Date.now() / 1000),
        };
        intents.set(intent.id, intent);
        if (key) idempotency.set(key, { fingerprint, intentId: intent.id });
        sideEffectCount += 1;
      }

      if (fault?.outcome === 'CREATE_COMMITTED_LOST_RESPONSE') {
        disconnect(form);
        return;
      }
      await respondOrHold(response, 200, intentResponse(intent, audience), fault);
      return;
    }

    const intentPath = /^\/v1\/payment_intents\/([^/]+)$/.exec(path);
    if ((request.method === 'GET' || browser) && intentPath?.[1]) {
      const expanded = Array.from(url.searchParams.entries()).some(
        ([key, value]) => key.startsWith('expand') && value === 'latest_charge',
      );
      const intent = findIntent(decodeURIComponent(intentPath[1]), response);
      if (!intent) return;
      const fault = consumeFault('RECONCILE', intent.metadata.bookingIntentId ?? null);
      if (fault?.outcome === 'UNAVAILABLE') {
        stripeError(response, 503, 'api_error', 'Provider temporarily unavailable');
      } else if (fault?.outcome === 'RATE_LIMITED') {
        response.setHeader('Retry-After', '1');
        stripeError(response, 429, 'rate_limit_error', 'Rate limit exceeded');
      } else if (fault?.outcome === 'PROCESSING') {
        sendJson(response, 200, {
          ...intentResponse(intent, audience, expanded),
          status: 'processing',
        });
      } else {
        sendJson(response, 200, intentResponse(intent, audience, expanded));
      }
      return;
    }

    const intentActionPath = /^\/v1\/payment_intents\/([^/]+)\/(confirm|capture|cancel)$/.exec(
      path,
    );
    if (request.method === 'POST' && intentActionPath?.[1] && intentActionPath[2]) {
      const intentId = decodeURIComponent(intentActionPath[1]);
      const action = intentActionPath[2];
      // A rejected duplicate is still a second dispatch by the application.
      if (action === 'capture') captureRequests++;
      const intent = findIntent(intentId, response);
      if (!intent) return;
      const form = browser?.form ?? new URLSearchParams(await readBody(request));
      if (lostRetry(form)) return;
      const purpose: ProviderOperationPurpose =
        action === 'confirm'
          ? 'AUTHORIZATION'
          : action === 'capture'
            ? 'CAPTURE'
            : 'AUTHORIZATION_RELEASE';
      const fault = consumeFault(purpose, intent.metadata.bookingIntentId ?? null);
      if (fault?.outcome === 'DEFINITIVE_REJECTION') {
        stripeError(
          response,
          402,
          'card_error',
          'Provider declined the operation',
          'card_declined',
        );
        return;
      }
      if (fault?.outcome === 'UNAVAILABLE') {
        stripeError(response, 503, 'api_error', 'Provider temporarily unavailable');
        return;
      }
      if (fault?.outcome === 'UNCOMMITTED_LOST_RESPONSE') {
        disconnect(form);
        return;
      }
      const processing = fault?.outcome === 'PROCESSING';

      if (action === 'confirm') {
        if (
          intent.status !== 'requires_confirmation' &&
          intent.status !== 'requires_payment_method'
        ) {
          stripeError(response, 400, 'invalid_request_error', 'Payment intent cannot be confirmed');
          return;
        }
        if (!intent.payment_method && form.get('payment_method')) {
          intent.payment_method = form.get('payment_method');
        }
        intent.status = processing ? 'processing' : 'requires_capture';
        intent.amount_capturable = processing ? 0 : intent.amount;
        if (!processing)
          intent.hold = {
            chargeId: id('ch_'),
            captureBefore:
              Math.floor((Date.now() + elapsed) / 1000) +
              (fault?.outcome === 'SHORT_HOLD'
                ? 60
                : fault?.outcome === 'EARLY_EXPIRY'
                  ? 600
                  : 7 * 86400),
          };
        sideEffectCount += 1;
        recordEvent(
          processing ? 'payment_intent.processing' : 'payment_intent.amount_capturable_updated',
          intent,
        );
      } else if (action === 'capture') {
        if (intent.status !== 'requires_capture') {
          stripeError(response, 400, 'invalid_request_error', 'Payment intent is not capturable');
          return;
        }
        const requestedAmount = form.get('amount_to_capture');
        const capturedAmount = requestedAmount ? Number(requestedAmount) : intent.amount;
        if (
          !Number.isInteger(capturedAmount) ||
          capturedAmount < 1 ||
          capturedAmount > intent.amount
        ) {
          stripeError(response, 400, 'invalid_request_error', 'Invalid capture amount');
          return;
        }
        intent.status = processing ? 'processing' : 'succeeded';
        intent.amount_capturable = 0;
        intent.amount_received = processing ? 0 : capturedAmount;
        sideEffectCount += 1;
        recordEvent(processing ? 'payment_intent.processing' : 'payment_intent.succeeded', intent);
      } else {
        if (intent.status !== 'requires_capture' && intent.status !== 'requires_confirmation') {
          stripeError(response, 400, 'invalid_request_error', 'Payment intent cannot be canceled');
          return;
        }
        intent.status = processing ? 'processing' : 'canceled';
        if (!processing) intent.canceled_at = Math.floor(Date.now() / 1000);
        intent.amount_capturable = 0;
        sideEffectCount += 1;
        recordEvent(processing ? 'payment_intent.processing' : 'payment_intent.canceled', intent);
      }

      if (fault?.outcome === 'CREATE_COMMITTED_LOST_RESPONSE') {
        disconnect(form);
        return;
      }
      await respondOrHold(response, 200, intentResponse(intent, audience), fault);
      return;
    }

    if (request.method === 'POST' && path === '/v1/refunds') {
      const body = await readBody(request);
      const form = new URLSearchParams(body);
      if (lostRetry(form)) return;
      const paymentIntentId = form.get('payment_intent');
      if (!paymentIntentId) {
        stripeError(response, 400, 'invalid_request_error', 'payment_intent is required');
        return;
      }
      const intent = intents.get(paymentIntentId);
      if (!intent || intent.status !== 'succeeded') {
        stripeError(response, 400, 'invalid_request_error', 'Payment intent is not refundable');
        return;
      }
      const refundAmount = form.get('amount') ? Number(form.get('amount')) : intent.amount_received;
      if (
        !Number.isInteger(refundAmount) ||
        refundAmount < 1 ||
        refundAmount > intent.amount_received
      ) {
        stripeError(response, 400, 'invalid_request_error', 'Invalid refund amount');
        return;
      }
      const fault = consumeFault('REFUND', intent.metadata.bookingIntentId ?? null);
      if (fault?.outcome === 'DEFINITIVE_REJECTION') {
        stripeError(response, 402, 'card_error', 'Provider declined the refund', 'card_declined');
        return;
      }
      if (fault?.outcome === 'UNAVAILABLE') {
        stripeError(response, 503, 'api_error', 'Provider temporarily unavailable');
        return;
      }
      const refund = {
        id: id('re_'),
        paymentIntentId,
        amount: refundAmount,
        status: fault?.outcome === 'PROCESSING' ? 'pending' : 'succeeded',
      };
      refunds.set(refund.id, refund);
      sideEffectCount += 1;
      if (fault?.outcome === 'CREATE_COMMITTED_LOST_RESPONSE') {
        recordEvent('charge.refunded', intent, {
          id: intent.hold?.chargeId,
          object: 'charge',
          payment_intent: intent.id,
          amount: intent.amount_received,
          amount_refunded: refund.amount,
          currency: intent.currency,
          refunded: refund.amount === intent.amount_received,
          refunds: {
            object: 'list',
            data: [
              {
                id: refund.id,
                object: 'refund',
                status: refund.status,
                amount: refund.amount,
                payment_intent: intent.id,
              },
            ],
          },
        });
        disconnect(form);
        return;
      }
      await respondOrHold(
        response,
        200,
        {
          id: refund.id,
          object: 'refund',
          amount: refund.amount,
          currency: intent.currency,
          payment_intent: refund.paymentIntentId,
          status: refund.status,
        },
        fault,
      );
      return;
    }

    stripeError(response, 404, 'invalid_request_error', 'Unrecognized request URL');
  }

  const server: Server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (response.headersSent) {
        if (!response.destroyed) response.destroy();
      } else {
        stripeError(response, 500, 'api_error', 'Simulator request failed');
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
  origin = 'http://127.0.0.1:' + address.port;

  const simulator: StripeSimulator = {
    runId,
    origin,
    applicationCredential,
    publishableKey,
    webhookSecret,
    advanceClock: async (requestedRunId: string, milliseconds: number) => {
      assertRun(requestedRunId);
      if (
        !Number.isSafeInteger(milliseconds) ||
        milliseconds < 0 ||
        !Number.isSafeInteger(elapsed + milliseconds)
      ) {
        throw Error('Invalid Stripe simulator clock advance');
      }
      elapsed += milliseconds;
      const timestamp = Math.floor((Date.now() + elapsed) / 1000);
      for (const intent of intents.values()) {
        if (
          intent.status === 'requires_capture' &&
          intent.hold &&
          intent.hold.captureBefore <= timestamp
        ) {
          intent.status = 'canceled';
          intent.canceled_at = timestamp;
          intent.amount_capturable = 0;
          recordEvent('payment_intent.canceled', intent);
        }
      }
    },
    inspect: async (requestedRunId: string): Promise<StripeLedgerSummary> => {
      assertRun(requestedRunId);
      const pendingIntents = Array.from(intents.values()).map((intent) => ({
        id: intent.id,
        amount: intent.amount,
        currency: intent.currency,
        captureMethod: intent.capture_method,
        status: intent.status,
      }));
      const pendingRefunds = Array.from(refunds.values()).map((refund) => ({ ...refund }));
      return {
        provider: 'STRIPE',
        paymentIntents: pendingIntents,
        refunds: pendingRefunds,
        requestsReceived,
        captureRequests,
        sideEffectCount,
        pendingEventIds: Array.from(events.keys()),
        pendingResponseIds: Array.from(heldResponses.keys()),
      };
    },
    selectFault: async (requestedRunId: string, input: SimulatorFaultSelection): Promise<void> => {
      assertRun(requestedRunId);
      if (input.provider !== 'STRIPE') throw new Error('fault provider does not match simulator');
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
    releaseEvent: async (
      requestedRunId: string,
      eventId: string,
    ): Promise<SignedWebhookFixture> => {
      assertRun(requestedRunId);
      const event = events.get(eventId);
      if (!event) throw new Error('Stripe event was not found in this run');
      return { ...event };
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
