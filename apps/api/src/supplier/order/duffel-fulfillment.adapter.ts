import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AuthoritativeFulfillmentGatewayPort,
  CancelOrderOutcome,
  CreateOrderInput,
  CreateOrderOutcome,
  OrderSnapshotOutcome,
  PassengerEnrichmentInput,
  PersistedOrderEvidence,
  PortInvocationControl,
  SupplierCancellationObservation,
  SupplierCandidateDiscoveryCriteria,
  SupplierCandidateDiscoveryOutcome,
  SupplierOrderObservation,
  SupplierOrderPaymentObservation,
} from '@/payment-fulfillment/ports';
import {
  BoundedSemaphore,
  parsePositiveIntegerSetting,
} from '@/payment-fulfillment/utils/bounded-semaphore';
import { DuffelCancellationService } from './duffel-cancellation.service';
import { DuffelOrderAdapter } from './duffel-order.adapter';
import { DuffelRecoveryService } from './duffel-recovery.service';
import { OrderSnapshotNormalizer } from './order-snapshot.normalizer';
import {
  asRecord,
  readString,
  readNullableString,
  readErrorStatus,
  readErrorMessage,
  isSupplierControl,
} from './duffel-supplier-values';
import { redactDuffelOrder, enrichRedactedDuffelOrder } from './duffel-supplier-evidence';
import { createOrder } from './duffel-supplier-create';
import { DefinitiveRejection } from '@/payment-fulfillment/ports/definitive-rejection';
import { observeOrder, observeOrderCancellation } from './duffel-supplier-observations';
import { observeOrderPayment } from './duffel-supplier-payment';
import { discoverCandidates } from './duffel-supplier-discovery';

@Injectable()
export class DuffelFulfillmentAdapter implements AuthoritativeFulfillmentGatewayPort {
  private readonly logger = new Logger(DuffelFulfillmentAdapter.name);
  readonly semaphore: BoundedSemaphore;

  constructor(
    private readonly orderAdapter: DuffelOrderAdapter,
    private readonly cancellationService: DuffelCancellationService,
    private readonly recoveryService: DuffelRecoveryService,
    private readonly normalizer: OrderSnapshotNormalizer,
    @Optional() semaphore?: BoundedSemaphore,
  ) {
    if (semaphore) {
      this.semaphore = semaphore;
    } else {
      const activeLimit = parsePositiveIntegerSetting(
        process.env.DUFFEL_ADMISSION_ACTIVE_LIMIT,
        10,
        'DUFFEL_ADMISSION_ACTIVE_LIMIT',
      );
      const queueLimit = parsePositiveIntegerSetting(
        process.env.DUFFEL_ADMISSION_QUEUE_LIMIT,
        100,
        'DUFFEL_ADMISSION_QUEUE_LIMIT',
      );
      const timeoutMs = parsePositiveIntegerSetting(
        process.env.DUFFEL_ADMISSION_TIMEOUT_MS,
        5000,
        'DUFFEL_ADMISSION_TIMEOUT_MS',
      );

      this.semaphore = new BoundedSemaphore(activeLimit, queueLimit, timeoutMs);
    }
  }

  redactDuffelOrder(duffelOrder: unknown): PersistedOrderEvidence {
    return redactDuffelOrder(duffelOrder);
  }
  enrichRedactedDuffelOrder(
    duffelOrder: unknown,
    passengerEnrichment: PassengerEnrichmentInput[],
    contactEmail: string,
  ): unknown {
    return enrichRedactedDuffelOrder(duffelOrder, passengerEnrichment, contactEmail);
  }
  async createOrder(
    input: CreateOrderInput,
    control: PortInvocationControl,
  ): Promise<CreateOrderOutcome> {
    return createOrder(this.orderAdapter, this.normalizer, this.semaphore, input, control);
  }
  async cancelOrder(orderId: string, control: PortInvocationControl): Promise<CancelOrderOutcome> {
    const release = await this.semaphore.acquire();
    const supplierControl = isSupplierControl(control) ? control : undefined;
    let dispatchCount = 0;
    let isOwnershipRejected = false;
    try {
      const beforeDispatch = async (kind?: 'CANCEL_QUOTE' | 'CANCEL_CONFIRM'): Promise<void> => {
        try {
          if (supplierControl?.prepareDispatchAttempt) {
            const dispatchKind = kind ?? (dispatchCount === 0 ? 'CANCEL_QUOTE' : 'CANCEL_CONFIRM');
            const attempt = await supplierControl.prepareDispatchAttempt({
              dispatchKind,
              dispatchIndex: dispatchCount++,
              orderId,
            });
            if (attempt?.beforeDispatch) {
              await attempt.beforeDispatch();
            }
          }
          await control.beforeInvoke();
        } catch (dispatchError: unknown) {
          isOwnershipRejected = true;
          throw dispatchError;
        }
      };

      const response = await this.orderAdapter.cancelOrder(orderId, beforeDispatch);
      return this.normalizeCancellationOutcome(orderId, response);
    } catch (error: unknown) {
      if (error instanceof DefinitiveRejection || isOwnershipRejected) {
        throw error;
      }
      if (readErrorStatus(error) === HttpStatus.TOO_MANY_REQUESTS) {
        throw error;
      }
      let recoveryOwnershipRejected = false;
      try {
        let attemptBeforeDispatch: (() => Promise<void>) | undefined;
        if (supplierControl?.prepareDispatchAttempt) {
          try {
            const attempt = await supplierControl.prepareDispatchAttempt({
              dispatchKind: 'OBSERVE_ORDER',
              dispatchIndex: dispatchCount++,
              orderId,
            });
            attemptBeforeDispatch = attempt?.beforeDispatch;
          } catch (dispatchError: unknown) {
            recoveryOwnershipRejected = true;
            throw dispatchError;
          }
        }
        const recoveryBeforeDispatch = async (): Promise<void> => {
          try {
            if (attemptBeforeDispatch) {
              await attemptBeforeDispatch();
            }
            await control.beforeInvoke();
          } catch (dispatchError: unknown) {
            recoveryOwnershipRejected = true;
            throw dispatchError;
          }
        };
        const recovered = await this.orderAdapter.retrieveOrder(orderId, recoveryBeforeDispatch);
        if (recovered && recovered.status === 'CANCELLED' && recovered.order_id === orderId) {
          return { success: true, orderId, status: 'CANCELLED' };
        }
      } catch (recoveryError: unknown) {
        if (recoveryOwnershipRejected) {
          return { success: false, orderId, status: 'OWNERSHIP_REJECTED' };
        }
        // Recovery lookup did not establish cancelled status
      }
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        {
          code: 'UPSTREAM_CANCELLATION_FAILED',
          message: readErrorMessage(error, 'Failed to cancel Duffel order'),
        },
        HttpStatus.BAD_GATEWAY,
      );
    } finally {
      release();
    }
  }

  private normalizeCancellationOutcome(orderId: string, value: unknown): CancelOrderOutcome {
    const response = asRecord(value);
    if (!response || response.success === false) {
      return {
        success: false,
        orderId,
        status: response && typeof response.status === 'string' ? response.status : undefined,
      };
    }

    const cancellationId = readString(response, 'id');
    const confirmedOrderId = readString(response, 'order_id');
    const confirmedAtStr = readNullableString(response, 'confirmed_at');
    const isConfirmedAtValid = Boolean(
      confirmedAtStr &&
      confirmedAtStr.trim().length > 0 &&
      !isNaN(new Date(confirmedAtStr).getTime()),
    );

    if (confirmedOrderId && confirmedOrderId !== orderId) {
      return {
        success: false,
        orderId,
        status: 'ORDER_MISMATCH',
      };
    }

    if (isConfirmedAtValid && !confirmedOrderId) {
      return {
        success: false,
        orderId,
        status: 'ORDER_MISMATCH',
      };
    }

    const rawStatus = readString(response, 'status');

    const hasTargetIdentity = confirmedOrderId === orderId;
    const hasValidCancellationId = Boolean(cancellationId && cancellationId.trim().length > 0);

    const isConfirmed = Boolean(hasTargetIdentity && hasValidCancellationId && isConfirmedAtValid);

    return {
      success: isConfirmed,
      orderId,
      status: isConfirmed ? 'CANCELLED' : typeof rawStatus === 'string' ? rawStatus : undefined,
    };
  }
  async retrieveOrderSnapshot(
    orderId: string,
    fallbackEvidence: PersistedOrderEvidence,
    passengerEnrichment: PassengerEnrichmentInput[],
    contactEmail: string,
    control: PortInvocationControl,
  ): Promise<OrderSnapshotOutcome> {
    const release = await this.semaphore.acquire();
    try {
      const supplierControl = isSupplierControl(control) ? control : undefined;
      if (supplierControl?.prepareDispatchAttempt) {
        const attempt = await supplierControl.prepareDispatchAttempt({
          dispatchKind: 'RETRIEVE_SNAPSHOT',
          dispatchIndex: 0,
          orderId,
        });
        if (attempt?.beforeDispatch) {
          await attempt.beforeDispatch();
        }
      }
      await control.beforeInvoke();

      let completeOrder: unknown;
      try {
        completeOrder = await this.recoveryService.retrieveCompleteOrder(orderId);
      } catch (err: unknown) {
        this.logger.warn(
          `Failed to retrieve complete Duffel order ${orderId}, falling back to enrichment: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        completeOrder = this.enrichRedactedDuffelOrder(
          fallbackEvidence,
          passengerEnrichment,
          contactEmail,
        );
      }

      const snaps = this.normalizer.mapDuffelOrderToSnapshots(completeOrder);
      const departureAtStr = snaps.flightSnapshot?.segments?.[0]?.departureAt;
      const departureAt = departureAtStr ? new Date(departureAtStr) : undefined;

      return {
        flightSnapshot: snaps.flightSnapshot,
        passengerSnapshot: snaps.passengerSnapshot,
        departureAt,
      };
    } finally {
      release();
    }
  }

  async observeOrder(
    orderId: string,
    control?: PortInvocationControl,
  ): Promise<SupplierOrderObservation> {
    return observeOrder(this.orderAdapter, this.semaphore, orderId, control);
  }
  async observeOrderPayment(
    orderId: string,
    control?: PortInvocationControl,
  ): Promise<SupplierOrderPaymentObservation> {
    return observeOrderPayment(this.orderAdapter, this.semaphore, orderId, control);
  }
  async observeOrderCancellation(
    orderId: string,
    control?: PortInvocationControl,
  ): Promise<SupplierCancellationObservation> {
    return observeOrderCancellation(this.orderAdapter, this.semaphore, orderId, control);
  }
  async discoverCandidates(
    criteria: SupplierCandidateDiscoveryCriteria,
    control?: PortInvocationControl,
  ): Promise<SupplierCandidateDiscoveryOutcome> {
    return discoverCandidates(this.orderAdapter, this.semaphore, criteria, control);
  }
}
