import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export type StripeIntent = {
  id: string;
  amount: number;
  currency: string;
  capture_method: 'manual';
  amount_capturable: number;
  amount_received: number;
  status: string;
  payment_method: string | null;
  metadata: Record<string, string>;
  created: number;
  customer: string | null;
  secret: string;
  hold?: { chargeId: string; captureBefore: number };
  canceled_at?: number;
};

export function intentResponse(
  intent: StripeIntent,
  audience: 'server' | 'browser' | 'event' = 'server',
  expanded = false,
): Record<string, unknown> {
  const summary = {
    id: intent.id,
    object: 'payment_intent',
    amount: intent.amount,
    amount_capturable: intent.amount_capturable,
    amount_received: intent.amount_received,
    capture_method: intent.capture_method,
    confirmation_method: 'automatic',
    created: intent.created,
    currency: intent.currency,
    livemode: false,
    status: intent.status,
  };
  if (audience === 'browser') return summary;
  const charge = intent.hold;
  return {
    ...summary,
    ...(audience === 'server' ? { client_secret: intent.secret } : {}),
    metadata: intent.metadata,
    customer: intent.customer,
    canceled_at: intent.canceled_at ?? null,
    payment_method: intent.payment_method,
    latest_charge: !charge
      ? null
      : !expanded
        ? charge.chargeId
        : {
            id: charge.chargeId,
            object: 'charge',
            payment_intent: intent.id,
            amount: intent.amount,
            amount_captured: intent.amount_received,
            currency: intent.currency,
            captured: intent.amount_received > 0,
            payment_method_details: {
              type: 'card',
              card: { capture_before: charge.captureBefore },
            },
          },
  };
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

export async function browserCommand(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  key: string,
  intents: Map<string, StripeIntent>,
): Promise<{ path: string; form: URLSearchParams } | null> {
  const origin = request.headers.origin;
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return null;
  const confirm = path === '/v1/payment_intents/confirm';
  if (!confirm && path !== '/v1/payment_intents/retrieve') return null;
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'POST');
      response.setHeader(
        'Access-Control-Allow-Headers',
        'authorization, content-type, x-stripe-client-secret',
      );
      response.writeHead(204);
      response.end();
      return null;
    }
  }
  if (request.method !== 'POST' || request.headers.authorization !== 'Bearer ' + key) return null;
  const secret = request.headers['x-stripe-client-secret'];
  if (typeof secret !== 'string') return null;
  const intent = intents.get(secret.split('_secret_')[0] ?? '');
  if (!intent || intent.secret !== secret) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(request));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 1) return null;
  const target = '/v1/payment_intents/' + intent.id;
  if (confirm) {
    if (!('payment_method' in payload) || payload.payment_method !== 'tok_fixture_1') return null;
    return {
      path: target + '/confirm',
      form: new URLSearchParams({ payment_method: 'tok_fixture_1' }),
    };
  }
  if (!('payment_intent_id' in payload) || payload.payment_intent_id !== intent.id) return null;
  return { path: target, form: new URLSearchParams() };
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function stripeError(
  response: ServerResponse,
  status: number,
  type: string,
  message: string,
  code?: string,
): void {
  sendJson(response, status, { error: { type, message, ...(code ? { code } : {}) } });
}

export function parseMetadata(form: URLSearchParams): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    const match = /^metadata\[([^\]]+)\]$/.exec(key);
    const field = match?.[1];
    if (field) metadata[field] = value;
  }
  return metadata;
}

export function fingerprintOf(form: URLSearchParams): string {
  const entries = Array.from(form.entries()).sort(
    ([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue),
  );
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export function customerEndpoint() {
  const allocations = new Map<string, { id: string; fingerprint: string }>();
  return async function allocate(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<number> {
    const form = new URLSearchParams(await readBody(request));
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || !form.get('email')?.trim()) {
      stripeError(
        response,
        400,
        'invalid_request_error',
        'Customer allocation requires an email and key',
      );
      return 0;
    }
    const fingerprint = fingerprintOf(form);
    const existing = allocations.get(key);
    if (existing && existing.fingerprint !== fingerprint) {
      stripeError(
        response,
        400,
        'idempotency_error',
        'Customer key already used for different parameters',
      );
      return 0;
    }
    const id = existing?.id ?? 'cus_' + randomUUID().replace(/-/g, '');
    if (!existing) allocations.set(key, { id, fingerprint });
    sendJson(response, 200, { object: 'customer', id, livemode: false });
    return existing ? 0 : 1;
  };
}
