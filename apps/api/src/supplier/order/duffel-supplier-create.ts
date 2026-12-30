import { HttpException, HttpStatus } from '@nestjs/common';
import {
  CreateOrderInput,
  CreateOrderOutcome,
  PortInvocationControl,
  LateOrderEvidence,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import { OrderSnapshotNormalizer } from './order-snapshot.normalizer';
import {
  asRecord,
  readString,
  readErrorStatus,
  readErrorMessage,
  isSupplierControl,
  UnknownRecord,
  isValidDecimalAmount,
  isValidCurrency,
  isValidNonNegativeDecimalAmount,
  safeAddDecimal,
  validateOfferItinerary,
} from './duffel-supplier-values';
import { redactDuffelOrder } from './duffel-supplier-evidence';
import { verifyOrder } from './duffel-supplier-pricing';

import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';

export async function createOrder(
  orderAdapter: DuffelOrderAdapter,
  normalizer: OrderSnapshotNormalizer,
  semaphore: BoundedSemaphore,
  input: CreateOrderInput,
  control: PortInvocationControl,
): Promise<CreateOrderOutcome> {
  const release = await semaphore.acquire();
  try {
    const isAuthoritative = Boolean(
      control.operationId || control.attemptId || control.claimFence || control.idempotencyKey,
    );

    if (!isAuthoritative) {
      await control.beforeInvoke();
    }

    const services =
      input.services && input.services.length > 0
        ? input.services.map(
            (s: { serviceId: string; quantity: number }): { id: string; quantity: number } => ({
              id: s.serviceId,
              quantity: s.quantity,
            }),
          )
        : undefined;

    const metadata =
      isAuthoritative || (services && services.length > 0)
        ? {
            bookingIntentId: input.metadata.bookingIntentId,
            paymentId: input.metadata.paymentId,
            ...(control.operationId ? { operationId: control.operationId } : {}),
            ...(control.attemptId ? { attemptId: control.attemptId } : {}),
          }
        : undefined;

    let rawOrder: unknown;
    let preparedPassengers: Array<Record<string, unknown>> = [];
    let calculatedTotalAmount: string | undefined;
    let totalCurrency: string | undefined;
    let offerRecord: UnknownRecord | null = null;
    let offerSlices: unknown[] = [];
    try {
      const hasServices = Array.isArray(input.services) && input.services.length > 0;
      const offer = await orderAdapter.getOfferById(
        input.offerId,
        4500,
        hasServices ? { return_available_services: true } : undefined,
      );
      offerRecord = asRecord(offer);
      if (!offerRecord) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Fresh offer is unavailable',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const returnedOfferId = readString(offerRecord, 'id');
      if (!returnedOfferId || returnedOfferId !== input.offerId) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Offer ID mismatch',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const expiresAtStr = readString(offerRecord, 'expires_at');
      if (!expiresAtStr) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Offer expiry is missing',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const expiryTime = new Date(expiresAtStr).getTime();
      if (Number.isNaN(expiryTime) || expiryTime <= Date.now()) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Offer has expired or expiry is invalid',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const totalAmount = readString(offerRecord, 'total_amount');
      totalCurrency = readString(offerRecord, 'total_currency');
      if (
        !totalAmount ||
        !totalCurrency ||
        !isValidDecimalAmount(totalAmount) ||
        !isValidCurrency(totalCurrency)
      ) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Fresh offer pricing is unavailable for Balance payment',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const aggregateServiceQuantities = new Map<string, number>();
      if (input.services && input.services.length > 0) {
        for (const s of input.services) {
          if (!Number.isInteger(s.quantity) || s.quantity <= 0) {
            throw new HttpException(
              {
                code: 'UPSTREAM_UNAVAILABLE',
                message: `Invalid service quantity for ${s.serviceId}`,
              },
              HttpStatus.BAD_GATEWAY,
            );
          }
          const current = aggregateServiceQuantities.get(s.serviceId) ?? 0;
          aggregateServiceQuantities.set(s.serviceId, current + s.quantity);
        }
      }

      const serviceAdditions: Array<{ amount: string; quantity: number }> = [];
      const aggregatedServicesPayload: Array<{ id: string; quantity: number }> = [];
      if (aggregateServiceQuantities.size > 0) {
        const availableServices = Array.isArray(offerRecord.available_services)
          ? offerRecord.available_services
          : [];
        for (const [serviceId, quantity] of aggregateServiceQuantities.entries()) {
          const matchedService = availableServices
            .map(asRecord)
            .find(
              (svc: UnknownRecord | null): boolean =>
                svc !== null && readString(svc, 'id') === serviceId,
            );
          if (!matchedService) {
            throw new HttpException(
              {
                code: 'UPSTREAM_UNAVAILABLE',
                message: `Service ${serviceId} pricing is unavailable on offer`,
              },
              HttpStatus.BAD_GATEWAY,
            );
          }
          const maxQty = matchedService.maximum_quantity;
          if (typeof maxQty === 'number' && quantity > maxQty) {
            throw new HttpException(
              {
                code: 'UPSTREAM_UNAVAILABLE',
                message: `Service ${serviceId} quantity exceeds maximum allowed`,
              },
              HttpStatus.BAD_GATEWAY,
            );
          }
          const svcAmount = readString(matchedService, 'total_amount');
          const svcCurrency = readString(matchedService, 'total_currency');
          if (
            !svcAmount ||
            !svcCurrency ||
            !isValidNonNegativeDecimalAmount(svcAmount) ||
            !isValidCurrency(svcCurrency)
          ) {
            throw new HttpException(
              {
                code: 'UPSTREAM_UNAVAILABLE',
                message: `Service ${serviceId} pricing is invalid on offer`,
              },
              HttpStatus.BAD_GATEWAY,
            );
          }
          if (svcCurrency !== totalCurrency) {
            throw new HttpException(
              {
                code: 'UPSTREAM_UNAVAILABLE',
                message: `Service ${serviceId} currency ${svcCurrency} does not match offer currency ${totalCurrency}`,
              },
              HttpStatus.BAD_GATEWAY,
            );
          }
          serviceAdditions.push({ amount: svcAmount, quantity });
          aggregatedServicesPayload.push({ id: serviceId, quantity });
        }
      }

      calculatedTotalAmount = safeAddDecimal(totalAmount, serviceAdditions);

      preparedPassengers = normalizer.preparePassengers(input.passengers, offer);
      offerSlices = validateOfferItinerary(offerRecord);
      const supplierControl = isSupplierControl(control) ? control : undefined;
      let preparedAttemptId: string | undefined;
      const onLateOrderEvidence = supplierControl?.onLateOrderEvidence
        ? async (rawOrderBody: unknown): Promise<void> => {
            const rawRec = asRecord(rawOrderBody);
            if (!rawRec) return;
            const ordId = readString(rawRec, 'id');
            if (!ordId) return;
            const bRef =
              readString(rawRec, 'booking_reference') ??
              readString(rawRec, 'bookingReference') ??
              '';
            const pStatus = asRecord(rawRec.payment_status);
            const lateEvidence: LateOrderEvidence = {
              operationId: control.operationId ?? '',
              attemptId: preparedAttemptId ?? control.attemptId ?? '',
              claimFence: control.claimFence,
              orderId: ordId,
              bookingReference: bRef,
              rawStatus:
                pStatus && pStatus.awaiting_payment === false
                  ? 'confirmed'
                  : (readString(rawRec, 'status') ?? 'unknown'),
              observedAt: new Date(),
              evidence: redactDuffelOrder(rawRec),
            };
            await supplierControl.onLateOrderEvidence!(lateEvidence);
          }
        : undefined;

      rawOrder = await orderAdapter.createOrder({
        selected_offers: [input.offerId],
        passengers: preparedPassengers,
        payments: [
          {
            type: 'balance',
            amount: calculatedTotalAmount,
            currency: totalCurrency,
          },
        ],
        services: aggregatedServicesPayload.length > 0 ? aggregatedServicesPayload : undefined,
        metadata,
        idempotencyKey:
          control.idempotencyKey ?? (control.operationId ? undefined : input.idempotencyKey),
        operationId: control.operationId,
        attemptId: control.attemptId,
        beforeDispatch: isAuthoritative
          ? async (): Promise<void> => {
              if (supplierControl?.prepareDispatchAttempt) {
                const attempt = await supplierControl.prepareDispatchAttempt({
                  dispatchKind: 'CREATE_ORDER',
                  dispatchIndex: 0,
                });
                if (attempt?.attemptId) {
                  preparedAttemptId = attempt.attemptId;
                }
                if (attempt?.beforeDispatch) {
                  await attempt.beforeDispatch();
                }
              }
              await control.beforeInvoke();
            }
          : undefined,
        onLateOrderEvidence,
        timeoutMs: control.timeoutMs,
      });
    } catch (error: unknown) {
      if (error instanceof DefinitiveRejection) throw error;
      if (error instanceof HttpException) throw error;
      if (readErrorStatus(error) === HttpStatus.TOO_MANY_REQUESTS) {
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
          message: readErrorMessage(error, 'Failed to create Duffel order'),
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    return verifyOrder(
      rawOrder,
      input,
      metadata !== undefined,
      calculatedTotalAmount,
      totalCurrency,
      preparedPassengers,
      offerSlices,
    );
  } finally {
    release();
  }
}
