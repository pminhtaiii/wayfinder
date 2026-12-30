import {
  NormalizedProviderOutcome,
  PortInvocationControl,
  SupplierCancellationObservation,
  SupplierOrderObservation,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import {
  isRecord,
  asRecord,
  readString,
  readNullableString,
  isSupplierControl,
  UnknownRecord,
  buildProvenance,
} from './duffel-supplier-values';
import { redactDuffelOrder } from './duffel-supplier-evidence';

export async function observeOrder(
  orderAdapter: DuffelOrderAdapter,
  semaphore: BoundedSemaphore,
  orderId: string,
  control?: PortInvocationControl,
): Promise<SupplierOrderObservation> {
  const release = await semaphore.acquire();
  try {
    const supplierControl = isSupplierControl(control) ? control : undefined;
    let lastPreparedAttemptId: string | undefined = undefined;
    const beforeDispatch = async (): Promise<void> => {
      if (supplierControl?.prepareDispatchAttempt) {
        const attempt = await supplierControl.prepareDispatchAttempt({
          dispatchKind: 'OBSERVE_ORDER',
          dispatchIndex: 0,
          orderId,
        });
        lastPreparedAttemptId = attempt?.attemptId;
        if (attempt?.beforeDispatch) {
          await attempt.beforeDispatch();
        }
      }
      await control?.beforeInvoke?.();
    };
    const completeOrder = await orderAdapter.retrieveCompleteOrder(orderId, beforeDispatch);
    if (!isRecord(completeOrder)) {
      return {
        outcome: 'UNRESOLVED',
        orderId: null,
        confirmed: false,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          undefined,
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: null,
        },
      };
    }

    const returnedId = readString(completeOrder, 'id');
    if (!returnedId || returnedId !== orderId) {
      return {
        outcome: 'UNRESOLVED',
        orderId: returnedId ?? null,
        confirmed: false,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          undefined,
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: returnedId ?? null,
        },
      };
    }

    const redacted = redactDuffelOrder(completeOrder);
    const bookingReference = readNullableString(completeOrder, 'booking_reference');
    const metadata = asRecord(completeOrder.metadata);
    const observedBookingIntentId = metadata
      ? (readString(metadata, 'bookingIntentId') ?? null)
      : null;
    const observedPaymentId = metadata ? (readString(metadata, 'paymentId') ?? null) : null;
    const cancelledAt = readNullableString(completeOrder, 'cancelled_at');
    const validCancelledAt = Boolean(
      cancelledAt && cancelledAt.trim().length > 0 && !isNaN(new Date(cancelledAt).getTime()),
    );
    const cancellation = asRecord(completeOrder.cancellation);
    const cancellationConfirmedAt = cancellation
      ? readNullableString(cancellation, 'confirmed_at')
      : undefined;
    const validCancellationConfirmedAt = Boolean(
      cancellationConfirmedAt &&
      cancellationConfirmedAt.trim().length > 0 &&
      !isNaN(new Date(cancellationConfirmedAt).getTime()),
    );
    const isCancelled = validCancelledAt || validCancellationConfirmedAt;

    if (isCancelled) {
      return {
        outcome: 'DEFINITIVE_FAILURE',
        orderId,
        bookingReference: bookingReference ?? null,
        rawStatus: 'cancelled',
        confirmed: false,
        slices: redacted.slices,
        passengers: redacted.passengers,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          'cancelled',
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedBookingReference: bookingReference ?? null,
          observedBookingIntentId,
          observedPaymentId,
        },
      };
    }

    const paymentStatus = asRecord(completeOrder.payment_status);
    const awaitingPayment = paymentStatus ? paymentStatus.awaiting_payment === true : undefined;

    if (awaitingPayment === true) {
      return {
        outcome: 'NONFINAL',
        orderId,
        bookingReference: bookingReference ?? null,
        rawStatus: 'awaiting_payment',
        confirmed: false,
        slices: redacted.slices,
        passengers: redacted.passengers,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          'awaiting_payment',
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedBookingReference: bookingReference ?? null,
          observedBookingIntentId,
          observedPaymentId,
        },
      };
    }

    // Authoritative confirmation requires positive valid evidence
    const hasBookingReference = Boolean(bookingReference && bookingReference.trim().length > 0);
    const isPaid = paymentStatus !== null && paymentStatus.awaiting_payment === false;
    const hasLinkage = Boolean(
      observedBookingIntentId &&
      observedBookingIntentId.trim().length > 0 &&
      observedPaymentId &&
      observedPaymentId.trim().length > 0,
    );
    const hasValidSlices =
      Array.isArray(redacted.slices) &&
      redacted.slices.length > 0 &&
      redacted.slices.every((s: unknown): boolean => {
        const sr = asRecord(s);
        if (!sr) return false;
        const segs = Array.isArray(sr.segments) ? sr.segments : [];
        return segs.length > 0;
      });
    const hasValidPassengers =
      Array.isArray(redacted.passengers) &&
      redacted.passengers.length > 0 &&
      redacted.passengers.every((p: unknown): boolean => {
        const pr = asRecord(p);
        if (!pr) return false;
        return Boolean(
          readString(pr, 'id') &&
          readString(pr, 'given_name') &&
          readString(pr, 'family_name') &&
          readString(pr, 'born_on'),
        );
      });

    if (!hasBookingReference || !isPaid || !hasLinkage || !hasValidSlices || !hasValidPassengers) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        bookingReference: bookingReference ?? null,
        rawStatus: readString(completeOrder, 'status') ?? null,
        confirmed: false,
        slices: redacted.slices,
        passengers: redacted.passengers,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          readString(completeOrder, 'status'),
        ),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedBookingReference: bookingReference ?? null,
          observedBookingIntentId,
          observedPaymentId,
        },
      };
    }

    return {
      outcome: 'CONFIRMED',
      orderId,
      bookingReference: bookingReference ?? null,
      rawStatus: 'confirmed',
      confirmed: true,
      slices: redacted.slices,
      passengers: redacted.passengers,
      observedAt: new Date(),
      provenance: buildProvenance(
        'AUTHORITATIVE_READ',
        control,
        'confirmed',
        lastPreparedAttemptId,
      ),
      linkage: {
        knownOrderMatched: true,
        observedOrderId: orderId,
        observedBookingReference: bookingReference ?? null,
        observedBookingIntentId,
        observedPaymentId,
      },
    };
  } catch (error: unknown) {
    return {
      outcome: 'UNRESOLVED',
      orderId: null,
      confirmed: false,
      observedAt: new Date(),
      provenance: buildProvenance('AUTHORITATIVE_READ', control),
      linkage: {
        knownOrderMatched: false,
        observedOrderId: null,
      },
      errorMessage: error instanceof Error ? error.message : undefined,
    };
  } finally {
    release();
  }
}

export async function observeOrderCancellation(
  orderAdapter: DuffelOrderAdapter,
  semaphore: BoundedSemaphore,
  orderId: string,
  control?: PortInvocationControl,
): Promise<SupplierCancellationObservation> {
  const release = await semaphore.acquire();
  try {
    const supplierControl = isSupplierControl(control) ? control : undefined;
    let dispatchIndex = 0;
    let lastPreparedAttemptId: string | undefined = undefined;
    const beforeDispatch = async (pageCursor?: string | null): Promise<void> => {
      if (supplierControl?.prepareDispatchAttempt) {
        const attempt = await supplierControl.prepareDispatchAttempt({
          dispatchKind: 'OBSERVE_CANCELLATION',
          dispatchIndex: dispatchIndex++,
          pageCursor,
          orderId,
        });
        lastPreparedAttemptId = attempt?.attemptId;
        if (attempt?.beforeDispatch) {
          await attempt.beforeDispatch();
        }
      }
      await control?.beforeInvoke?.();
    };
    const cancellationResult = await orderAdapter.listOrderCancellations(orderId, beforeDispatch);
    const cancellations = Array.isArray(cancellationResult)
      ? cancellationResult
      : cancellationResult.cancellations;
    const isComplete = Array.isArray(cancellationResult) ? true : cancellationResult.isComplete;

    if (!Array.isArray(cancellations) || cancellations.length === 0 || !isComplete) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        cancellationId: null,
        confirmed: false,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          undefined,
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: orderId,
        },
      };
    }

    const matching = cancellations
      .map(asRecord)
      .filter(
        (cRec: UnknownRecord | null): cRec is UnknownRecord =>
          cRec !== null && readString(cRec, 'order_id') === orderId,
      );

    if (matching.length === 0) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        cancellationId: null,
        confirmed: false,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          undefined,
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: orderId,
        },
      };
    }

    // Prioritize confirmed cancellation over pending quote
    const targetCancellation =
      matching.find((cRec: UnknownRecord): boolean => {
        const cat = readNullableString(cRec, 'confirmed_at');
        const cid = readString(cRec, 'id');
        return Boolean(
          cid &&
          cid.trim().length > 0 &&
          cat &&
          cat.trim().length > 0 &&
          !isNaN(new Date(cat).getTime()),
        );
      }) ?? matching[0]!;

    const cancellationId = readString(targetCancellation, 'id');
    if (!cancellationId || cancellationId.trim().length === 0) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        cancellationId: null,
        confirmed: false,
        observedAt: new Date(),
        provenance: buildProvenance(
          'AUTHORITATIVE_READ',
          control,
          undefined,
          lastPreparedAttemptId,
        ),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: orderId,
        },
      };
    }

    const confirmedAtStr = readNullableString(targetCancellation, 'confirmed_at');
    const isConfirmed = Boolean(
      confirmedAtStr &&
      confirmedAtStr.trim().length > 0 &&
      !isNaN(new Date(confirmedAtStr).getTime()),
    );

    const refundAmountStr = readNullableString(targetCancellation, 'refund_amount');
    let refundAmount: number | undefined = undefined;
    if (refundAmountStr !== null && refundAmountStr !== undefined) {
      if (/^(0|[1-9]\d*)(\.\d+)?$/.test(refundAmountStr.trim())) {
        const num = Number(refundAmountStr);
        if (Number.isFinite(num) && num >= 0) {
          refundAmount = num;
        }
      }
    }

    let refundCurrency = readString(targetCancellation, 'refund_currency');
    if (refundCurrency && (refundCurrency === '???' || !/^[A-Z]{3}$/.test(refundCurrency))) {
      refundCurrency = undefined;
    }

    const rawStatus = readString(targetCancellation, 'status') ?? null;

    const outcome: NormalizedProviderOutcome = isConfirmed ? 'CONFIRMED' : 'NONFINAL';

    return {
      outcome,
      orderId,
      cancellationId,
      canceledAt: isConfirmed && confirmedAtStr ? new Date(confirmedAtStr) : undefined,
      refundAmount,
      refundCurrency,
      rawStatus,
      confirmed: isConfirmed,
      observedAt: new Date(),
      provenance: buildProvenance('AUTHORITATIVE_READ', control, rawStatus, lastPreparedAttemptId),
      linkage: {
        knownOrderMatched: true,
        observedOrderId: orderId,
      },
    };
  } catch (error: unknown) {
    return {
      outcome: 'UNRESOLVED',
      orderId,
      cancellationId: null,
      confirmed: false,
      observedAt: new Date(),
      provenance: buildProvenance('AUTHORITATIVE_READ', control),
      linkage: {
        knownOrderMatched: false,
        observedOrderId: orderId,
      },
      errorMessage: error instanceof Error ? error.message : undefined,
    };
  } finally {
    release();
  }
}
