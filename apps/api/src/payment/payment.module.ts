import { Module } from '@nestjs/common';
import { IdempotencyModule } from '@/idempotency/idempotency.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentService } from './payment.service';
import { PaymentRefundService } from './payment-refund.service';
import { EnrolledCancellationRefundService } from './enrolled-cancellation-refund.service';
import { PaymentMethodsModule } from './payment-methods.module';
import { PaymentController } from './payment.controller';
import { PaymentWebhookController } from './payment-webhook.controller';
import { PaymentWebhookService } from './payment-webhook.service';
import { SupplierAncillaryModule } from '@/supplier/ancillary/supplier-ancillary.module';
import { SupplierOrderModule } from '@/supplier/order/supplier-order.module';
import { AuditModule } from '../audit/audit.module';
import { PaymentCronService } from './payment-cron.service';
import { BookingStateModule } from '../booking-lifecycle/booking-state.module';
import { AdminRefundController } from './admin-refund.controller';
import { AdminReconciliationController } from './admin-reconciliation.controller';
import { FulfillmentReconciliationService } from '@/payment-fulfillment/fulfillment-reconciliation.service';
import { AncillaryPaymentValidationService } from './ancillary-payment-validation.service';
import { BookingIntentModule } from '../booking-intent/booking-intent.module';
import { RefundModule } from '../refund/refund.module';
import { RefundSettlementModule } from '../refund-settlement/refund-settlement.module';
import { PaymentFulfillmentModule } from '@/payment-fulfillment/payment-fulfillment.module';
import { DomainEventsModule } from '@/domain-events/domain-events.module';

@Module({
  imports: [
    PrismaModule,
    SupplierAncillaryModule,
    SupplierOrderModule,
    AuditModule,
    IdempotencyModule,
    RefundModule,
    RefundSettlementModule,
    BookingStateModule,
    BookingIntentModule,
    PaymentMethodsModule,
    PaymentFulfillmentModule,
    DomainEventsModule,
  ],
  controllers: [
    PaymentController,
    PaymentWebhookController,
    AdminRefundController,
    AdminReconciliationController,
  ],
  providers: [
    FulfillmentReconciliationService,
    EnrolledCancellationRefundService,
    PaymentService,
    PaymentRefundService,
    PaymentWebhookService,
    PaymentCronService,
    AncillaryPaymentValidationService,
  ],
  exports: [
    IdempotencyModule,
    PaymentMethodsModule,
    PaymentService,
    PaymentRefundService,
    PaymentWebhookService,
    AncillaryPaymentValidationService,
  ],
})
export class PaymentModule {}
