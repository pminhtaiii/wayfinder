'use server';

import { z } from 'zod';
import { backendClient, type TransportResult } from '@/lib/server/backend-client';

const endpoint = '/api/admin/booking-reconciliation';
const id = z.string().uuid();
const time = z.string().datetime({ offset: true });
const summary = z.object({
  id,
  state: z.enum([
    'AUTHORIZING',
    'READY_FOR_SUPPLIER',
    'SUPPLIER_UNCERTAIN',
    'SUPPLIER_CONFIRMED',
    'CAPTURE_UNCERTAIN',
    'COMPENSATING',
    'COMPLETED',
    'DEFINITIVE_FAILURE',
  ]),
  firstUncertainAt: time,
  escalatedAt: time.nullable(),
  lastReconciledAt: time.nullable(),
  nextReconcileAt: time.nullable(),
  authorizationExpiresAt: time.nullish(),
  recoveryMarginMs: z.number().int().positive().nullish(),
});
const detail = summary.extend({
  operations: z.array(
    z.object({
      purpose: z.enum([
        'PAYMENT_INTENT_CREATE',
        'AUTHORIZATION',
        'ORDER_CREATE',
        'CAPTURE',
        'ORDER_CANCEL',
        'AUTHORIZATION_RELEASE',
        'REFUND',
        'RECONCILE',
      ]),
      status: z.enum([
        'NOT_STARTED',
        'PREPARED',
        'UNRESOLVED',
        'CONFIRMED',
        'DEFINITIVE_FAILURE',
        'COMPENSATED',
      ]),
      lastObservedAt: time.nullable(),
    }),
  ),
});
const result = z.object({
  outcome: z.enum([
    'resolved',
    'busy',
    'inactive',
    'capture-verified',
    'order-verified',
    'pending',
    'ownership-lost',
  ]),
});
export type QueueItem = z.infer<typeof summary>;
export type CaseDetail = z.infer<typeof detail>;
type Failure = 'unauthenticated' | 'forbidden' | 'unavailable';
const unavailable = { ok: false, reason: 'unavailable' } as const;

function project<T>(
  response: TransportResult<T>,
): { ok: true; data: T } | { ok: false; reason: Failure } {
  if (response.ok) return response;
  if (response.kind === 'http' && response.status === 403)
    return { ok: false, reason: 'forbidden' };
  if (response.kind === 'http' ? response.status === 401 : response.cause === 'missing_token')
    return { ok: false, reason: 'unauthenticated' };
  return unavailable;
}

export async function listCases() {
  const rows = project(await backendClient.request(endpoint, summary.array()));
  if (!rows.ok) return rows;
  return {
    ok: true,
    data: rows.data.filter(
      (item) => item.state !== 'COMPLETED' && item.state !== 'DEFINITIVE_FAILURE',
    ),
  } as const;
}

export async function loadCase(caseId: string) {
  if (!id.safeParse(caseId).success) return unavailable;
  const response = project(await backendClient.request(endpoint + '/' + caseId, detail));
  return response.ok && response.data.id !== caseId ? unavailable : response;
}

export async function reconcile(caseId: string) {
  if (!id.safeParse(caseId).success) return unavailable;
  return project(
    await backendClient.request(endpoint + '/' + caseId + '/reconcile', result, {
      method: 'POST',
      redirect: 'error',
    }),
  );
}
