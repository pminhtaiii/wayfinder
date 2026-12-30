import { ConflictException, Logger } from '@nestjs/common';
import type { Payment, Prisma } from '@prisma/client';
import type {
  PaymentIdempotencyService,
  SagaOwnership,
} from '@/idempotency/payment-idempotency.service';
import type { BookingEventPublisherService } from '@/domain-events';
import type { BookingLifecycleService } from '@/booking-lifecycle/booking-lifecycle.service';
import type { AuditService } from '@/audit/audit.service';
import type { PrismaService } from '@/prisma/prisma.service';
import type { FulfillmentGatewayPort, PaymentGatewayPort, PortInvocationControl } from '../ports';

export type ConfirmationServices = {
  prisma: PrismaService;
  idempotency: PaymentIdempotencyService;
  paymentGateway: PaymentGatewayPort;
  fulfillmentGateway: FulfillmentGatewayPort;
  bookingLifecycleService: BookingLifecycleService;
  auditService: AuditService;
  logger: Logger;
  publisher?: BookingEventPublisherService;
};

export type Confirmation = {
  payment: Payment & { stripePaymentIntentId: string };
  userId: string;
  ownership: SagaOwnership;
  control: PortInvocationControl;
};

export type BookingConfirmation = Confirmation & {
  payment: BoundPayment;
  bookingId: string;
};

export type BoundPayment = Prisma.PaymentGetPayload<{
  include: {
    ancillarySelection: { include: { seatSelections: true; baggageSelections: true } };
  };
}> & { stripePaymentIntentId: string };

export function isOwnershipLost(error: unknown): boolean {
  return error instanceof ConflictException && error.message.includes('ownership');
}

export function describeError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
