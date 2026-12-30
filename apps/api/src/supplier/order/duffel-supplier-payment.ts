import {
  PortInvocationControl,
  SupplierOrderPaymentObservation,
} from '@/payment-fulfillment/ports';
import { BoundedSemaphore } from '@/payment-fulfillment/utils/bounded-semaphore';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import {
  asRecord,
  readString,
  isSupplierControl,
  UnknownRecord,
  isValidDecimalAmount,
  isValidCurrency,
  buildProvenance,
} from './duffel-supplier-values';

export async function observeOrderPayment(
  orderAdapter: DuffelOrderAdapter,
  semaphore: BoundedSemaphore,
  orderId: string,
  control?: PortInvocationControl,
): Promise<SupplierOrderPaymentObservation> {
  const release = await semaphore.acquire();
  try {
    const supplierControl = isSupplierControl(control) ? control : undefined;
    let dispatchIndex = 0;
    let lastPreparedAttemptId: string | undefined = undefined;
    const beforeDispatch = async (pageCursor?: string | null): Promise<void> => {
      if (supplierControl?.prepareDispatchAttempt) {
        const attempt = await supplierControl.prepareDispatchAttempt({
          dispatchKind: 'OBSERVE_PAYMENT',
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
    const { payments, isComplete } = await orderAdapter.listPayments(orderId, beforeDispatch);
    if (!Array.isArray(payments) || payments.length === 0) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        paymentId: null,
        paidFromBalance: false,
        observedAt: new Date(),
        provenance: buildProvenance('AUTHORITATIVE_READ', control),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: orderId,
        },
      };
    }

    const orderPayments = payments
      .map(asRecord)
      .filter(
        (p: UnknownRecord | null): p is UnknownRecord =>
          p !== null && readString(p, 'order_id') === orderId,
      );

    if (orderPayments.length === 0) {
      return {
        outcome: 'UNRESOLVED',
        orderId,
        paymentId: null,
        paidFromBalance: false,
        observedAt: new Date(),
        provenance: buildProvenance('AUTHORITATIVE_READ', control),
        linkage: {
          knownOrderMatched: false,
          observedOrderId: orderId,
        },
      };
    }

    let succeededPayment: UnknownRecord | undefined;
    let pendingPayment: UnknownRecord | undefined;
    let allFailed = true;

    for (const p of orderPayments) {
      const rawStatus = readString(p, 'status');
      if (rawStatus === 'succeeded') {
        allFailed = false;
        const pid = readString(p, 'id');
        const amtStr = readString(p, 'amount');
        const curr = readString(p, 'currency');
        if (
          pid &&
          pid.trim().length > 0 &&
          amtStr &&
          isValidDecimalAmount(amtStr) &&
          curr &&
          isValidCurrency(curr)
        ) {
          succeededPayment = p;
          break;
        }
      } else if (rawStatus === 'pending') {
        pendingPayment = p;
        allFailed = false;
      } else if (rawStatus !== 'failed') {
        allFailed = false;
      }
    }

    if (succeededPayment) {
      const paymentId = readString(succeededPayment, 'id') ?? null;
      const isBalance = readString(succeededPayment, 'type') === 'balance';
      const rawStatus = readString(succeededPayment, 'status') ?? 'succeeded';
      const amountStr = readString(succeededPayment, 'amount');
      const amount = amountStr && isValidDecimalAmount(amountStr) ? Number(amountStr) : undefined;
      const currency = readString(succeededPayment, 'currency');
      const liveMode =
        typeof succeededPayment.live_mode === 'boolean' ? succeededPayment.live_mode : undefined;

      return {
        outcome: 'CONFIRMED',
        orderId,
        paymentId,
        amount,
        currency,
        paidFromBalance: isBalance,
        rawStatus,
        observedAt: new Date(),
        provenance: buildProvenance('AUTHORITATIVE_READ', control, rawStatus),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedPaymentId: paymentId,
          ...(liveMode !== undefined
            ? { observedSupplierEnvironment: liveMode ? 'production' : 'test' }
            : {}),
        },
      };
    }

    if (pendingPayment) {
      const paymentId = readString(pendingPayment, 'id') ?? null;
      const isBalance = readString(pendingPayment, 'type') === 'balance';
      const rawStatus = readString(pendingPayment, 'status') ?? 'pending';
      const amountStr = readString(pendingPayment, 'amount');
      const amount = amountStr && isValidDecimalAmount(amountStr) ? Number(amountStr) : undefined;
      const currency = readString(pendingPayment, 'currency');
      const liveMode =
        typeof pendingPayment.live_mode === 'boolean' ? pendingPayment.live_mode : undefined;

      return {
        outcome: 'NONFINAL',
        orderId,
        paymentId,
        amount,
        currency,
        paidFromBalance: isBalance,
        rawStatus,
        observedAt: new Date(),
        provenance: buildProvenance('AUTHORITATIVE_READ', control, rawStatus),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedPaymentId: paymentId,
          ...(liveMode !== undefined
            ? { observedSupplierEnvironment: liveMode ? 'production' : 'test' }
            : {}),
        },
      };
    }

    if (allFailed && orderPayments.length > 0) {
      if (!isComplete) {
        const first = orderPayments[0]!;
        const paymentId = readString(first, 'id') ?? null;
        const isBalance = readString(first, 'type') === 'balance';
        const rawStatus = readString(first, 'status') ?? 'failed';
        const amountStr = readString(first, 'amount');
        const amount = amountStr && isValidDecimalAmount(amountStr) ? Number(amountStr) : undefined;
        const currency = readString(first, 'currency');
        const liveMode = typeof first.live_mode === 'boolean' ? first.live_mode : undefined;

        return {
          outcome: 'UNRESOLVED',
          orderId,
          paymentId,
          amount,
          currency,
          paidFromBalance: isBalance,
          rawStatus,
          observedAt: new Date(),
          provenance: buildProvenance(
            'AUTHORITATIVE_READ',
            control,
            rawStatus,
            lastPreparedAttemptId,
          ),
          linkage: {
            knownOrderMatched: true,
            observedOrderId: orderId,
            observedPaymentId: paymentId,
            ...(liveMode !== undefined
              ? { observedSupplierEnvironment: liveMode ? 'production' : 'test' }
              : {}),
          },
        };
      }
      const first = orderPayments[0]!;
      const paymentId = readString(first, 'id') ?? null;
      const isBalance = readString(first, 'type') === 'balance';

      return {
        outcome: 'DEFINITIVE_FAILURE',
        orderId,
        paymentId,
        paidFromBalance: isBalance,
        rawStatus: 'failed',
        observedAt: new Date(),
        provenance: buildProvenance('AUTHORITATIVE_READ', control, 'failed', lastPreparedAttemptId),
        linkage: {
          knownOrderMatched: true,
          observedOrderId: orderId,
          observedPaymentId: paymentId,
        },
      };
    }

    const target = orderPayments[0]!;
    const paymentId = readString(target, 'id') ?? null;
    const isBalance = readString(target, 'type') === 'balance';
    const rawStatus = readString(target, 'status') ?? null;

    return {
      outcome: 'UNRESOLVED',
      orderId,
      paymentId,
      paidFromBalance: isBalance,
      rawStatus,
      observedAt: new Date(),
      provenance: buildProvenance('AUTHORITATIVE_READ', control, rawStatus),
      linkage: {
        knownOrderMatched: true,
        observedOrderId: orderId,
        observedPaymentId: paymentId,
      },
    };
  } catch (error: unknown) {
    return {
      outcome: 'UNRESOLVED',
      orderId,
      paymentId: null,
      paidFromBalance: false,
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
