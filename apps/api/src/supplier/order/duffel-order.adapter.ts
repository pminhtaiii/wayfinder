import { randomUUID } from 'crypto';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';
import { Duffel } from '@duffel/api';
import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import {
  DUFFEL_SDK,
  DUFFEL_SDK_CONFIGURATION,
  DuffelRateBudgetService,
} from '@/supplier/core/duffel-core.module';
import type { DuffelSdkConfiguration } from '@/supplier/core/duffel-core.module';
import type { BudgetReservationResult } from '@/supplier/core/duffel-rate-budget.service';
import { listPayments, listOrderCancellations } from './duffel-supplier-lists';

export type DuffelOrderPaymentParam = {
  type: 'balance' | string;
  amount: string;
  currency: string;
};

export type DuffelCreateOrderParams = {
  selected_offers: string[];
  passengers: Array<Record<string, unknown>>;
  payments?: DuffelOrderPaymentParam[];
  services?: Array<{ id: string; quantity: number }>;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  operationId?: string;
  attemptId?: string;
  beforeDispatch?: () => Promise<void>;
  onLateOrderEvidence?: (rawOrder: unknown) => Promise<void>;
  timeoutMs?: number;
};

@Injectable()
export class DuffelOrderAdapter {
  private readonly logger = new Logger(DuffelOrderAdapter.name);

  constructor(
    @Inject(DUFFEL_SDK) private readonly duffel: Duffel,
    @Inject(DUFFEL_SDK_CONFIGURATION) private readonly configuration: DuffelSdkConfiguration,
    private readonly rateBudgetService: DuffelRateBudgetService,
  ) {}

  async createOrder(input: DuffelCreateOrderParams): Promise<unknown> {
    await this.reserveAttempt();
    await input.beforeDispatch?.();

    const controller = new AbortController();
    const timeoutMs =
      typeof input.timeoutMs === 'number' &&
      Number.isFinite(input.timeoutMs) &&
      input.timeoutMs >= 130000
        ? input.timeoutMs
        : 130000;
    const timeoutError = new HttpException(
      'Duffel order creation timed out.',
      HttpStatus.GATEWAY_TIMEOUT,
    );
    let timeoutHandle: NodeJS.Timeout | undefined;
    let retentionHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>(
      (_resolve: (value: never) => void, reject: (reason?: unknown) => void): void => {
        timeoutHandle = setTimeout((): void => {
          if (!input.onLateOrderEvidence) {
            controller.abort();
          }
          reject(timeoutError);
        }, timeoutMs);
      },
    );

    if (input.onLateOrderEvidence) {
      const retentionMs = Math.max(160000, timeoutMs + 30000);
      retentionHandle = setTimeout((): void => {
        controller.abort();
      }, retentionMs);
    }

    const supplierKey = input.idempotencyKey ?? input.operationId ?? randomUUID();
    const orderPromise = (async (): Promise<unknown> => {
      const response = await fetch(`${this.configuration.basePath}/air/orders`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.configuration.token}`,
          'Duffel-Version': 'v2',
          'Content-Type': 'application/json',
          'Idempotency-Key': `${supplierKey}-duffel-order`,
        },
        body: JSON.stringify({
          data: {
            type: 'instant',
            selected_offers: input.selected_offers,
            passengers: input.passengers,
            payments: input.payments && input.payments.length > 0 ? input.payments : undefined,
            services: input.services && input.services.length > 0 ? input.services : undefined,
            metadata: input.metadata,
          },
        }),
      });
      const body: unknown = await response.json().catch((): never => {
        throw Object.assign(new Error('Failed to create Duffel order'), {
          status: response.status,
        });
      });
      if (
        input.operationId &&
        response.status === 422 &&
        this.isRecord(body) &&
        !body.data &&
        Array.isArray(body.errors) &&
        body.errors.length === 1 &&
        this.isRecord(body.errors[0]) &&
        body.errors[0].type === 'invalid_request_error' &&
        body.errors[0].code === 'invalid_order'
      ) {
        throw new DefinitiveRejection('ORDER_CREATE');
      }
      if (!response.ok || this.hasErrors(body)) {
        throw Object.assign(new Error(this.errorMessage(body)), { status: response.status });
      }
      if (!this.isRecord(body) || !('data' in body)) {
        throw Object.assign(new Error('Failed to create Duffel order'), {
          status: response.status,
        });
      }
      return body.data;
    })();

    let timedOut = false;
    orderPromise
      .then(async (bodyData: unknown): Promise<void> => {
        if (retentionHandle) clearTimeout(retentionHandle);
        if (timedOut && input.onLateOrderEvidence) {
          let sinkTimeoutHandle: NodeJS.Timeout | undefined;
          const sinkTimeoutPromise = new Promise<never>(
            (_resolve: (value: never) => void, reject: (reason: Error) => void): void => {
              sinkTimeoutHandle = setTimeout((): void => {
                reject(new Error('SINK_DELIVERY_TIMEOUT'));
              }, 10000);
            },
          );
          try {
            await Promise.race([input.onLateOrderEvidence(bodyData), sinkTimeoutPromise]);
          } catch (sinkError: unknown) {
            const isTimeout =
              sinkError instanceof Error && sinkError.message === 'SINK_DELIVERY_TIMEOUT';
            this.logger.error(
              JSON.stringify({
                event: 'LATE_ORDER_EVIDENCE_SINK_FAILED',
                classification: isTimeout ? 'SINK_DELIVERY_TIMEOUT' : 'SINK_DELIVERY_FAILURE',
                operationId: this.sanitizeLogId(input.operationId),
                attemptId: this.sanitizeLogId(input.attemptId),
              }),
            );
          } finally {
            if (sinkTimeoutHandle) clearTimeout(sinkTimeoutHandle);
          }
        }
      })
      .catch((lateError: unknown): void => {
        if (retentionHandle) clearTimeout(retentionHandle);
        if (timedOut) {
          const isAbort =
            (lateError instanceof Error && lateError.name === 'AbortError') ||
            controller.signal.aborted;
          this.logger.warn(
            JSON.stringify({
              event: 'LATE_ORDER_PROVIDER_REQUEST_FAILED',
              classification: isAbort ? 'TRANSPORT_RETENTION_EXPIRED' : 'PROVIDER_DISPATCH_FAILURE',
              operationId: this.sanitizeLogId(input.operationId),
              attemptId: this.sanitizeLogId(input.attemptId),
            }),
          );
        }
      });

    try {
      return await Promise.race([orderPromise, timeoutPromise]);
    } catch (error: unknown) {
      if (error === timeoutError) {
        timedOut = true;
      }
      if (error instanceof DefinitiveRejection) throw error;
      if (error instanceof HttpException) {
        throw error;
      }
      if (this.statusOf(error) === HttpStatus.TOO_MANY_REQUESTS) {
        throw new HttpException(
          {
            code: 'UPSTREAM_RATE_LIMITED',
            message: 'Duffel API rate limit exceeded',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Failed to create Duffel order',
        },
        HttpStatus.BAD_GATEWAY,
      );
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (!timedOut && retentionHandle) {
        clearTimeout(retentionHandle);
      }
    }
  }

  async getOfferById(
    offerId: string,
    timeoutMs = 4500,
    options?: { return_available_services?: boolean },
  ): Promise<unknown> {
    const timeoutError = new Error('Duffel offer lookup timed out.');
    timeoutError.name = 'DuffelTimeoutError';
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>(
      (_resolve: (value: never) => void, reject: (reason?: unknown) => void): void => {
        timeoutHandle = setTimeout((): void => reject(timeoutError), timeoutMs);
      },
    );

    try {
      const offerPromise = (async (): Promise<unknown> => {
        await this.reserveAttempt();
        const getParams =
          options?.return_available_services !== undefined
            ? { return_available_services: options.return_available_services }
            : undefined;
        const response = await (getParams
          ? this.duffel.offers.get(offerId, getParams)
          : this.duffel.offers.get(offerId));
        return response.data;
      })();
      return await Promise.race([offerPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async createCancellationQuote(
    duffelOrderId: string,
    beforeDispatch?: () => Promise<void>,
  ): Promise<unknown> {
    return this.meteredCall(
      (): Promise<{ data: unknown }> =>
        this.duffel.orderCancellations.create({ order_id: duffelOrderId }),
      'UPSTREAM_CANCELLATION_QUOTE_FAILED',
      'Failed to create cancellation quote',
      beforeDispatch,
    );
  }

  async confirmCancellationQuote(
    quoteId: string,
    beforeDispatch?: () => Promise<void>,
  ): Promise<unknown> {
    const result = await this.meteredCall(
      (): Promise<{ data: unknown }> => this.duffel.orderCancellations.confirm(quoteId),
      'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
      'Failed to confirm Duffel cancellation quote',
      beforeDispatch,
    );
    const cancellation = this.requireRecord(
      result,
      'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
      'Invalid Duffel cancellation response',
    );
    const confirmedAt = this.nullableString(cancellation.confirmed_at) ?? null;
    const refundAmount = this.nullableString(cancellation.refund_amount);
    return {
      id: this.requireString(
        cancellation.id,
        'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
        'Invalid Duffel cancellation response',
      ),
      order_id: this.requireString(
        cancellation.order_id,
        'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
        'Invalid Duffel cancellation response',
      ),
      status: confirmedAt ? 'CONFIRMED' : 'PENDING',
      refund_amount: refundAmount,
      refund_currency: this.nullableString(cancellation.refund_currency),
      refundable: refundAmount !== null && refundAmount !== undefined && Number(refundAmount) > 0,
      confirmed_at: confirmedAt,
    };
  }

  async cancelOrder(duffelOrderId: string, beforeDispatch?: () => Promise<void>): Promise<unknown> {
    const quote = await this.meteredCall(
      (): Promise<{ data: unknown }> =>
        this.duffel.orderCancellations.create({ order_id: duffelOrderId }),
      'UPSTREAM_CANCELLATION_QUOTE_FAILED',
      'Failed to create cancellation quote',
      beforeDispatch,
    );
    const quoteRecord = this.requireRecord(
      quote,
      'UPSTREAM_CANCELLATION_QUOTE_FAILED',
      'Invalid Duffel cancellation quote',
    );
    const quoteId = this.requireString(
      quoteRecord.id,
      'UPSTREAM_CANCELLATION_QUOTE_FAILED',
      'Invalid Duffel cancellation quote',
    );
    return this.meteredCall(
      (): Promise<{ data: unknown }> => this.duffel.orderCancellations.confirm(quoteId),
      'UPSTREAM_CANCELLATION_CONFIRM_FAILED',
      'Failed to confirm Duffel cancellation quote',
      beforeDispatch,
    );
  }

  async retrieveOrder(
    duffelOrderId: string,
    beforeDispatch?: () => Promise<void>,
  ): Promise<{
    id: string;
    order_id: string;
    status: 'ACTIVE' | 'CANCELLED';
    cancelled_at: string | null;
    cancellation_id: string | null;
  }> {
    const result = await this.meteredCall(
      (): Promise<{ data: unknown }> => this.duffel.orders.get(duffelOrderId),
      'UPSTREAM_ORDER_RETRIEVAL_FAILED',
      'Failed to retrieve Duffel order',
      beforeDispatch,
    );
    const order = this.requireRecord(
      result,
      'UPSTREAM_ORDER_RETRIEVAL_FAILED',
      'Invalid Duffel order response',
    );
    const orderId = this.requireString(
      order.id,
      'UPSTREAM_ORDER_RETRIEVAL_FAILED',
      'Invalid Duffel order response',
    );
    const cancellation = this.isRecord(order.cancellation) ? order.cancellation : undefined;
    const rawCancelledAt = this.nullableString(order.cancelled_at);
    const isCancelledAtValid = Boolean(
      rawCancelledAt &&
      rawCancelledAt.trim().length > 0 &&
      !isNaN(new Date(rawCancelledAt).getTime()),
    );
    const rawConfirmedAt = this.nullableString(cancellation?.confirmed_at);
    const isConfirmedAtValid = Boolean(
      rawConfirmedAt &&
      rawConfirmedAt.trim().length > 0 &&
      !isNaN(new Date(rawConfirmedAt).getTime()),
    );

    return {
      id: orderId,
      order_id: orderId,
      status: isCancelledAtValid || isConfirmedAtValid ? 'CANCELLED' : 'ACTIVE',
      cancelled_at: isCancelledAtValid && rawCancelledAt ? rawCancelledAt : null,
      cancellation_id: this.nullableString(cancellation?.id) ?? null,
    };
  }

  async retrieveCompleteOrder(
    duffelOrderId: string,
    beforeDispatch?: () => Promise<void>,
  ): Promise<unknown> {
    const result = await this.meteredCall(
      (): Promise<{ data: unknown }> => this.duffel.orders.get(duffelOrderId),
      'UPSTREAM_ORDER_RETRIEVAL_FAILED',
      'Failed to retrieve Duffel order',
      beforeDispatch,
    );
    return this.requireRecord(
      result,
      'UPSTREAM_ORDER_RETRIEVAL_FAILED',
      'Invalid Duffel order response',
    );
  }

  async listOrders(
    params?: {
      booking_reference?: string;
      offer_id?: string;
      limit?: number;
      after?: string;
    },
    beforeDispatch?: () => Promise<void>,
  ): Promise<{
    data: unknown[];
    meta?: { after?: string | null };
    isTerminal: boolean;
    isComplete: boolean;
  }> {
    await this.reserveAttempt();
    if (beforeDispatch) {
      await beforeDispatch();
    }
    const result = await this.duffel.orders.list(params);
    const data = Array.isArray(result?.data) ? result.data : [];
    const metaRecord = this.isRecord(result?.meta) ? result.meta : undefined;
    const rawAfter = metaRecord?.after;
    let nextCursor: string | null = null;
    let isTerminal = false;
    let isComplete = false;

    if (typeof rawAfter === 'string' && rawAfter.trim().length > 0) {
      nextCursor = rawAfter;
      isTerminal = false;
      isComplete = false;
    } else if (rawAfter === null || rawAfter === '') {
      nextCursor = null;
      isTerminal = true;
      isComplete = true;
    } else {
      nextCursor = null;
      isTerminal = false;
      isComplete = false;
    }

    return {
      data,
      meta: metaRecord ? { after: nextCursor } : undefined,
      isTerminal,
      isComplete,
    };
  }

  async listPayments(
    orderId: string,
    beforeDispatch?: (cursor?: string | null) => Promise<void>,
  ): Promise<{ payments: unknown[]; isComplete: boolean }> {
    return listPayments(() => this.reserveAttempt(), this.configuration, orderId, beforeDispatch);
  }
  async listOrderCancellations(
    orderId: string,
    beforeDispatch?: (cursor?: string | null) => Promise<void>,
  ): Promise<{ cancellations: unknown[]; isComplete: boolean }> {
    return listOrderCancellations(
      () => this.reserveAttempt(),
      this.duffel,
      orderId,
      beforeDispatch,
    );
  }
  private async reserveAttempt(): Promise<void> {
    const result: BudgetReservationResult = await this.rateBudgetService.reserveAttempt();
    if (!result.ok) {
      if (result.error === 'UNAVAILABLE') {
        throw new HttpException(
          {
            message: 'Duffel rate budget store temporarily unavailable',
            code: 'BUDGET_UNAVAILABLE',
            retryAfterSeconds: result.retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new HttpException(
        {
          message: 'Daily Duffel API rate limit exceeded',
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: result.retryAfterSeconds,
          resetAt: result.resetAt,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async meteredCall(
    call: () => Promise<{ data: unknown }>,
    code: string,
    fallbackMessage: string,
    beforeDispatch?: () => Promise<void>,
  ): Promise<unknown> {
    await this.reserveAttempt();
    if (beforeDispatch) {
      await beforeDispatch();
    }
    try {
      const response = await call();
      return response.data;
    } catch (error: unknown) {
      if (
        code === 'UPSTREAM_CANCELLATION_CONFIRM_FAILED' &&
        this.isRecord(error) &&
        // Duffel SDK exceptions expose the response status in meta. If two
        // status fields are supplied, conflicting evidence must stay uncertain.
        (error.meta === undefined
          ? error.status === 422
          : this.isRecord(error.meta) &&
            error.meta.status === 422 &&
            (error.status === undefined || error.status === 422)) &&
        Array.isArray(error.errors) &&
        error.errors.length === 1 &&
        this.isRecord(error.errors[0]) &&
        error.errors[0].type === 'invalid_request_error' &&
        error.errors[0].code === 'cancellation_rejected'
      ) {
        throw new DefinitiveRejection('ORDER_CANCEL');
      }
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        {
          code,
          message: fallbackMessage,
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  private requireRecord(value: unknown, code: string, message: string): Record<string, unknown> {
    if (this.isRecord(value)) {
      return value;
    }
    throw new HttpException({ code, message }, HttpStatus.BAD_GATEWAY);
  }

  private requireString(value: unknown, code: string, message: string): string {
    if (typeof value === 'string') {
      return value;
    }
    throw new HttpException({ code, message }, HttpStatus.BAD_GATEWAY);
  }

  private nullableString(value: unknown): string | null | undefined {
    return typeof value === 'string' || value === null ? value : undefined;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private hasErrors(value: unknown): boolean {
    return this.isRecord(value) && Boolean(value.errors);
  }

  private errorMessage(value: unknown): string {
    if (!this.isRecord(value)) {
      return 'Failed to create Duffel order';
    }
    const errors = value.errors;
    if (Array.isArray(errors)) {
      const firstError = errors[0];
      if (this.isRecord(firstError) && typeof firstError.message === 'string') {
        return firstError.message;
      }
    }
    return 'Failed to create Duffel order';
  }

  private statusOf(value: unknown): number | undefined {
    return this.isRecord(value) && typeof value.status === 'number' ? value.status : undefined;
  }

  private sanitizeLogId(id: unknown): string | null {
    if (typeof id !== 'string') return null;
    const trimmed = id.trim();
    if (trimmed.length === 0 || trimmed.length > 128) return null;
    if (!/^[A-Za-z0-9_.:%-]{1,128}$/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
}
