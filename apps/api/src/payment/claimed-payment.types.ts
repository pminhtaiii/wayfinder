import { PrismaService } from '@/prisma/prisma.service';
import { StripeService } from '@/common/stripe.service';
import { PaymentIdempotencyService } from '@/idempotency/payment-idempotency.service';
import { AuditService } from '@/audit/audit.service';
import { CreatePaymentDto } from '@/payment/dto/create-payment.dto';
import { PaymentResponseDto } from '@/payment/dto/payment-response.dto';
import { Prisma, PaymentStatus } from '@prisma/client';
import {
  ProviderOperationService,
  type ProviderOperationRef,
} from '@/payment-fulfillment/provider-operation.service';
import {
  FulfillmentWorkflowRepository,
  type WorkflowClaim,
} from '@/payment-fulfillment/fulfillment-workflow.repository';
import { type PaymentGatewayPort } from '@/payment-fulfillment/ports';
import type { ValidatedAncillaryPayment } from '@/payment/ancillary-payment-validation.service';

export interface ClaimedPayment {
  prisma: PrismaService;
  stripeService: StripeService;
  idempotencyService: PaymentIdempotencyService;
  auditService: AuditService;
  providerOperationService: ProviderOperationService;
  workflowRepository: FulfillmentWorkflowRepository;
  paymentGateway: PaymentGatewayPort;
  dto: CreatePaymentDto;
  idempotencyKey: string;
  userId: string;
  ipAddress: string;
  validatedAncillary?: ValidatedAncillaryPayment;
  boundAmount?: number;
  intent: {
    id: string;
    status: string;
    userId: string;
    confirmedPrice: Prisma.Decimal | string;
    currency: string;
    currentAncillarySelectionId: string | null;
    ancillaryVersion: number | null;
    intentExpiresAt: Date | null;
    offerExpiresAt: Date | null;
  };
  pendingReplay?: PaymentResponseDto;
}

export interface IntentReservation {
  paymentId: string;
  operation: ProviderOperationRef;
  stripeCustomerId: string;
  amountInCents: number;
  currency: string;
  currentPayment: { status: PaymentStatus; stripePaymentIntentId: string | null } | null;
  currentOperation: { status: string } | null;
  ensureAuthorizationPrepared(): Promise<ProviderOperationRef>;
}

export interface PaymentLease {
  readonly claim: WorkflowClaim;
  readonly claimLost: boolean;
  triggerRenewal(): Promise<void>;
  settleRenewals(): Promise<void>;
  stopRenewalTimer(): Promise<void>;
  checkClaimLoss(paymentId: string): Promise<PaymentResponseDto | null>;
  safeRelease(): Promise<boolean>;
}
