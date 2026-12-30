import { Injectable, Optional } from '@nestjs/common';
import { StripeService } from './stripe.service';
import {
  AuthoritativePaymentGatewayPort,
  PortInvocationControl,
  AuthorizeHoldOutcome,
  CapturePaymentOutcome,
  VoidHoldOutcome,
  CreatePaymentIntentInput,
  CreatePaymentIntentOutcome,
  StripeObservationLinkageFacts,
  NormalizedProviderOutcome,
} from '@/payment-fulfillment/ports';
import {
  BoundedSemaphore,
  parsePositiveIntegerSetting,
} from '@/payment-fulfillment/utils/bounded-semaphore';
import {
  extractLinkage,
  isRecord,
  isDefinitiveStripeError,
  normalizeStatus,
} from './stripe-observation';
import { observePaymentIntent } from './stripe-intent';
import { observeCapture, observeRelease } from './stripe-capture';
import { observeRefund } from './stripe-refund';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';
@Injectable()
export class StripePaymentAdapter implements AuthoritativePaymentGatewayPort {
  private readonly _semaphore: BoundedSemaphore;

  constructor(
    private readonly stripeService: StripeService,
    @Optional() semaphore?: BoundedSemaphore,
  ) {
    if (semaphore) {
      this._semaphore = semaphore;
    } else {
      const activeLimit = parsePositiveIntegerSetting(
        process.env.STRIPE_ADMISSION_ACTIVE_LIMIT,
        20,
        'STRIPE_ADMISSION_ACTIVE_LIMIT',
      );
      const queueLimit = parsePositiveIntegerSetting(
        process.env.STRIPE_ADMISSION_QUEUE_LIMIT,
        100,
        'STRIPE_ADMISSION_QUEUE_LIMIT',
      );
      const timeoutMs = parsePositiveIntegerSetting(
        process.env.STRIPE_ADMISSION_TIMEOUT_MS,
        5000,
        'STRIPE_ADMISSION_TIMEOUT_MS',
      );
      this._semaphore = new BoundedSemaphore(activeLimit, queueLimit, timeoutMs);
    }
  }

  get semaphore(): BoundedSemaphore {
    return this._semaphore;
  }

  async authorizeHold(
    intentId: string,
    control: PortInvocationControl,
  ): Promise<AuthorizeHoldOutcome> {
    if (!intentId || typeof intentId !== 'string' || intentId.trim() === '') {
      return {
        status: 'invalid',
        intentId: intentId ?? '',
        rawStatus: 'missing_id',
      };
    }
    const release = await this._semaphore.acquire();
    try {
      await control.beforeInvoke();
      const pi = await this.stripeService.retrievePaymentIntent(intentId);
      const status = normalizeStatus(pi.status);
      return {
        status,
        intentId,
        amount: pi.amount,
        currency: pi.currency,
        rawStatus: pi.status,
      };
    } finally {
      release();
    }
  }

  async capturePayment(
    intentId: string,
    captureKey: string,
    control: PortInvocationControl,
  ): Promise<CapturePaymentOutcome> {
    if (!intentId || typeof intentId !== 'string' || intentId.trim() === '') {
      return {
        success: false,
        intentId: intentId ?? '',
        status: 'invalid',
        capturedAmount: 0,
      };
    }
    const release = await this._semaphore.acquire();
    try {
      await control.beforeInvoke();
      const capture = control.operationId
        ? this.stripeService.capturePaymentIntent(intentId, undefined, captureKey, false)
        : this.stripeService.capturePaymentIntent(intentId, undefined, captureKey);
      const pi = await capture.catch((error: unknown) => {
        if (
          control.operationId &&
          error instanceof Error &&
          'type' in error &&
          error.type === 'StripeCardError' &&
          'statusCode' in error &&
          error.statusCode === 402 &&
          'code' in error &&
          error.code === 'card_declined'
        ) {
          throw new DefinitiveRejection('CAPTURE');
        }
        throw error;
      });
      return {
        success: pi.status === 'succeeded',
        intentId,
        status: pi.status,
        capturedAmount: pi.amount_received ?? pi.amount,
        currency: pi.currency,
      };
    } finally {
      release();
    }
  }

  async voidHold(intentId: string, control: PortInvocationControl): Promise<VoidHoldOutcome> {
    if (!intentId || typeof intentId !== 'string' || intentId.trim() === '') {
      return {
        success: false,
        intentId: intentId ?? '',
        status: 'invalid',
      };
    }
    const release = await this._semaphore.acquire();
    try {
      await control.beforeInvoke();
      const voidKey = `${intentId}-stripe-void`;
      const pi = await this.stripeService.cancelPaymentIntent(intentId, voidKey);
      return {
        success: pi.id === intentId && pi.status === 'canceled',
        intentId: pi.id,
        status: pi.status,
      };
    } finally {
      release();
    }
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
    control: PortInvocationControl,
  ): Promise<CreatePaymentIntentOutcome> {
    const observedAt = new Date();
    const emptyLinkage: StripeObservationLinkageFacts = {
      observedStripeCustomerId: null,
      observedBookingIntentId: null,
      observedPaymentId: null,
    };

    const hasBookingIntentId =
      typeof input.bookingIntentId === 'string' && input.bookingIntentId.trim() !== '';
    const hasPaymentId = typeof input.paymentId === 'string' && input.paymentId.trim() !== '';
    const hasIdempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim() !== '';
    const hasValidAmount =
      typeof input.amount === 'number' && Number.isSafeInteger(input.amount) && input.amount > 0;
    const hasValidCurrency =
      typeof input.currency === 'string' && /^[A-Za-z]{3}$/.test(input.currency.trim());

    if (
      !hasBookingIntentId ||
      !hasPaymentId ||
      !hasIdempotencyKey ||
      !hasValidAmount ||
      !hasValidCurrency
    ) {
      return {
        outcome: 'DEFINITIVE_FAILURE',
        intentId: null,
        clientSecret: null,
        observedAt,
        provenance: {
          provider: 'STRIPE',
          source: 'HTTP_RESPONSE',
          observedAt,
          attemptId: control.attemptId,
          operationId: control.operationId,
          claimFence: control.claimFence,
          rawStatus: 'invalid_request',
        },
        linkage: emptyLinkage,
        errorMessage: 'Invalid payment create parameters',
      };
    }

    const release = await this._semaphore.acquire();
    try {
      await control.beforeInvoke();

      const metadata: Record<string, string> = {
        ...(input.metadata ?? {}),
        bookingIntentId: input.bookingIntentId.trim(),
        paymentId: input.paymentId.trim(),
      };

      const customerId =
        typeof input.stripeCustomerId === 'string' && input.stripeCustomerId.trim() !== ''
          ? input.stripeCustomerId.trim()
          : undefined;

      let pi: unknown;
      try {
        pi = await this.stripeService.createPaymentIntent(
          input.amount,
          input.currency.trim(),
          customerId,
          metadata,
          input.idempotencyKey.trim(),
        );
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const isDefinitive = isDefinitiveStripeError(error);
        const outcome: NormalizedProviderOutcome = isDefinitive
          ? 'DEFINITIVE_FAILURE'
          : 'UNRESOLVED';

        return {
          outcome,
          intentId: null,
          clientSecret: null,
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'HTTP_RESPONSE',
            observedAt: new Date(),
            attemptId: control.attemptId,
            operationId: control.operationId,
            claimFence: control.claimFence,
            rawStatus: 'error',
          },
          linkage: emptyLinkage,
          errorMessage: err.message,
        };
      }

      if (!isRecord(pi)) {
        return {
          outcome: 'UNRESOLVED',
          intentId: null,
          clientSecret: null,
          observedAt: new Date(),
          provenance: {
            provider: 'STRIPE',
            source: 'HTTP_RESPONSE',
            observedAt: new Date(),
            attemptId: control.attemptId,
            operationId: control.operationId,
            claimFence: control.claimFence,
            rawStatus: 'unrecognized_response',
          },
          linkage: emptyLinkage,
          errorMessage: 'Unrecognized Stripe response format',
        };
      }

      const intentId =
        typeof pi['id'] === 'string' && pi['id'].trim() !== '' ? pi['id'].trim() : null;
      const clientSecret =
        typeof pi['client_secret'] === 'string' && pi['client_secret'].trim() !== ''
          ? pi['client_secret'].trim()
          : null;
      const rawStatus = typeof pi['status'] === 'string' ? pi['status'] : undefined;
      const amount = typeof pi['amount'] === 'number' ? pi['amount'] : undefined;
      const currency = typeof pi['currency'] === 'string' ? pi['currency'] : undefined;

      const linkage = extractLinkage(pi);

      const matchesAmount = amount === input.amount;
      const matchesCurrency =
        typeof currency === 'string' &&
        currency.toLowerCase() === input.currency.trim().toLowerCase();
      const matchesBookingIntent = linkage.observedBookingIntentId === input.bookingIntentId.trim();
      const matchesPayment = linkage.observedPaymentId === input.paymentId.trim();
      const matchesCustomer =
        customerId === undefined || linkage.observedStripeCustomerId === customerId;

      const hasValidIdentity = intentId !== null && clientSecret !== null;
      const hasConsistentEvidence =
        hasValidIdentity &&
        matchesAmount &&
        matchesCurrency &&
        matchesBookingIntent &&
        matchesPayment &&
        matchesCustomer;

      let outcome: NormalizedProviderOutcome = 'UNRESOLVED';
      if (!hasConsistentEvidence) {
        outcome = 'UNRESOLVED';
      } else if (rawStatus === 'canceled') {
        outcome = 'DEFINITIVE_FAILURE';
      } else if (rawStatus === 'processing') {
        outcome = 'NONFINAL';
      } else if (
        rawStatus === 'requires_payment_method' ||
        rawStatus === 'requires_confirmation' ||
        rawStatus === 'requires_action'
      ) {
        outcome = 'CONFIRMED';
      } else {
        outcome = 'UNRESOLVED';
      }

      return {
        outcome,
        intentId,
        clientSecret,
        amount,
        currency,
        rawStatus,
        observedAt: new Date(),
        provenance: {
          provider: 'STRIPE',
          source: 'HTTP_RESPONSE',
          observedAt: new Date(),
          attemptId: control.attemptId,
          operationId: control.operationId,
          claimFence: control.claimFence,
          rawStatus,
        },
        linkage,
      };
    } finally {
      release();
    }
  }

  observePaymentIntent(
    ...args: Parameters<AuthoritativePaymentGatewayPort['observePaymentIntent']>
  ) {
    return observePaymentIntent(this.stripeService, this._semaphore, ...args);
  }

  observeCapture(...args: Parameters<AuthoritativePaymentGatewayPort['observeCapture']>) {
    return observeCapture(this.stripeService, this._semaphore, ...args);
  }

  observeRelease(...args: Parameters<AuthoritativePaymentGatewayPort['observeRelease']>) {
    return observeRelease(this.stripeService, this._semaphore, ...args);
  }

  observeRefund(...args: Parameters<AuthoritativePaymentGatewayPort['observeRefund']>) {
    return observeRefund(this.stripeService, this._semaphore, ...args);
  }
}
