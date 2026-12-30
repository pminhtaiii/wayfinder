import { Duffel } from '@duffel/api';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { DuffelSdkConfiguration } from '@/supplier/core/duffel-core.module';
import { isRecord } from './duffel-supplier-values';

export async function listPayments(
  reserveAttempt: () => Promise<void>,
  configuration: DuffelSdkConfiguration,
  orderId: string,
  beforeDispatch?: (cursor?: string | null) => Promise<void>,
): Promise<{ payments: unknown[]; isComplete: boolean }> {
  const allPayments: unknown[] = [];
  let cursor: string | undefined = undefined;
  const seenCursors = new Set<string>();
  const maxPages = 10;
  let pages = 0;
  let isComplete = false;

  while (pages < maxPages) {
    pages++;
    await reserveAttempt();
    if (beforeDispatch) {
      await beforeDispatch(cursor ?? null);
    }
    const cursorParam = cursor ? `&after=${encodeURIComponent(cursor)}` : '';
    const url = `${configuration.basePath}/air/payments?order_id=${encodeURIComponent(orderId)}${cursorParam}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${configuration.token}`,
        'Duffel-Version': 'v2',
        'Content-Type': 'application/json',
      },
    });
    if (!response.ok) {
      throw new HttpException(
        {
          code: 'UPSTREAM_PAYMENT_LOOKUP_FAILED',
          message: 'Failed to retrieve Duffel order payments',
        },
        response.status === 429 ? HttpStatus.TOO_MANY_REQUESTS : HttpStatus.BAD_GATEWAY,
      );
    }
    const json: unknown = await response.json();
    if (isRecord(json) && Array.isArray(json.data)) {
      allPayments.push(...json.data);
      const meta = isRecord(json.meta) ? json.meta : undefined;
      const rawAfter = meta?.after;
      if (typeof rawAfter === 'string' && rawAfter.trim().length > 0) {
        if (seenCursors.has(rawAfter)) {
          isComplete = false;
          break;
        }
        seenCursors.add(rawAfter);
        cursor = rawAfter;
        if (pages >= maxPages) {
          isComplete = false;
          break;
        }
      } else if (rawAfter === null || rawAfter === '') {
        isComplete = true;
        break;
      } else {
        isComplete = false;
        break;
      }
    } else {
      isComplete = false;
      break;
    }
  }
  return { payments: allPayments, isComplete };
}

export async function listOrderCancellations(
  reserveAttempt: () => Promise<void>,
  duffel: Duffel,
  orderId: string,
  beforeDispatch?: (cursor?: string | null) => Promise<void>,
): Promise<{ cancellations: unknown[]; isComplete: boolean }> {
  const allCancellations: unknown[] = [];
  let cursor: string | undefined = undefined;
  const seenCursors = new Set<string>();
  const maxPages = 10;
  let pages = 0;
  let isComplete = false;

  while (pages < maxPages) {
    pages++;
    await reserveAttempt();
    if (beforeDispatch) {
      await beforeDispatch(cursor ?? null);
    }
    const params: { order_id: string; after?: string } = { order_id: orderId };
    if (cursor) {
      params.after = cursor;
    }
    let result: unknown;
    try {
      result = await duffel.orderCancellations.list(params);
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        {
          code: 'UPSTREAM_CANCELLATIONS_LIST_FAILED',
          message: 'Failed to list Duffel order cancellations',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const data =
      isRecord(result) && Array.isArray(result.data)
        ? result.data
        : Array.isArray(result)
          ? result
          : [];
    allCancellations.push(...data);
    const meta = isRecord(result) && isRecord(result.meta) ? result.meta : undefined;
    const rawAfter = meta?.after;
    if (typeof rawAfter === 'string' && rawAfter.trim().length > 0) {
      if (seenCursors.has(rawAfter)) {
        isComplete = false;
        break;
      }
      seenCursors.add(rawAfter);
      cursor = rawAfter;
      if (pages >= maxPages) {
        isComplete = false;
        break;
      }
    } else if (rawAfter === null || rawAfter === '') {
      isComplete = true;
      break;
    } else {
      isComplete = false;
      break;
    }
  }
  return { cancellations: allCancellations, isComplete };
}
