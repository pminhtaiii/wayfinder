import { Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/audit/audit.service';
import { PaymentStatus, PaymentEventSource, Prisma } from '@prisma/client';
import { canTransition, getPreDisputeStatus, resolveDisputeStatus } from './payment-state-machine';

export class PaymentDisputes {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly logger: Logger,
  ) {}

  /**
   * Handles charge.dispute.created webhook events.
   * Stores pre_dispute_status and transitions Payment to DISPUTED.
   */
  async handleDisputeCreated(event: Record<string, unknown>): Promise<void> {
    const data = event.data as Record<string, unknown>;
    const dispute = data.object as Record<string, unknown>;
    const paymentIntentId = dispute.payment_intent as string;

    if (!paymentIntentId) {
      this.logger.warn('charge.dispute.created event missing payment_intent, skipping');
      return;
    }

    const payment = await this.prisma.payment.findUnique({
      where: { stripePaymentIntentId: paymentIntentId },
    });

    if (!payment) {
      this.logger.error({
        message: `Payment not found for stripePaymentIntentId: ${paymentIntentId}`,
        eventType: 'charge.dispute.created',
      });
      return;
    }

    const currentStatus = payment.status as PaymentStatus;

    // Validate: only SUCCEEDED, PARTIALLY_REFUNDED, REFUNDED can transition to DISPUTED
    if (!canTransition(currentStatus, PaymentStatus.DISPUTED)) {
      this.logger.error({
        message: `ALERT: Cannot transition from ${currentStatus} to DISPUTED. Dropping event.`,
        level: 'ALERT',
        paymentId: payment.id,
        currentStatus,
      });
      return;
    }

    // Store pre_dispute_status before transitioning
    const preDisputeStatus = getPreDisputeStatus(currentStatus);

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.DISPUTED,
          preDisputeStatus,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          eventType: 'charge.dispute.created',
          previousStatus: currentStatus,
          newStatus: PaymentStatus.DISPUTED,
          amount: dispute.amount as number,
          source: PaymentEventSource.WEBHOOK,
          stripeEventId: event.id as string,
          createdBy: 'stripe_webhook',
          metadata: event as Prisma.InputJsonValue,
        },
      });
    });

    await this.auditService.createLog(this.prisma, {
      userId: null,
      action: 'dispute_opened',
      resourceType: 'Payment',
      resourceId: payment.id,
      metadata: {
        preDisputeStatus,
        disputeAmount: dispute.amount,
        stripeEventId: event.id,
      },
    });

    this.logger.log({
      message: `Dispute opened for payment ${payment.id}`,
      paymentId: payment.id,
      preDisputeStatus,
      transition: `${currentStatus} -> DISPUTED`,
    });
  }

  /**
   * Handles charge.dispute.closed webhook events.
   * If won: restores pre_dispute_status. If lost: transitions to CHARGEBACK_LOST.
   */
  async handleDisputeClosed(event: Record<string, unknown>): Promise<void> {
    const data = event.data as Record<string, unknown>;
    const dispute = data.object as Record<string, unknown>;
    const paymentIntentId = dispute.payment_intent as string;
    const reason = dispute.reason as string | undefined;

    if (!paymentIntentId) {
      this.logger.warn('charge.dispute.closed event missing payment_intent, skipping');
      return;
    }

    const payment = await this.prisma.payment.findUnique({
      where: { stripePaymentIntentId: paymentIntentId },
    });

    if (!payment) {
      this.logger.error({
        message: `Payment not found for stripePaymentIntentId: ${paymentIntentId}`,
        eventType: 'charge.dispute.closed',
      });
      return;
    }

    const currentStatus = payment.status as PaymentStatus;

    if (currentStatus !== PaymentStatus.DISPUTED) {
      this.logger.error({
        message: `ALERT: Dispute closed for payment not in DISPUTED state (current: ${currentStatus}). Dropping event.`,
        level: 'ALERT',
        paymentId: payment.id,
      });
      return;
    }

    // Determine outcome: Stripe sends 'won', 'lost', or 'warning_closed' (inquiry-type)
    const rawDisputeStatus = dispute.status as string;

    // warning_closed: inquiry closed without a chargeback — merchant retains funds, treat as won
    if (
      rawDisputeStatus !== 'won' &&
      rawDisputeStatus !== 'lost' &&
      rawDisputeStatus !== 'warning_closed'
    ) {
      this.logger.error({
        message: `ALERT: Unrecognised dispute status '${rawDisputeStatus}' for payment ${payment.id}. Dropping event.`,
        level: 'ALERT',
        paymentId: payment.id,
        disputeStatus: rawDisputeStatus,
      });
      return;
    }

    const outcome: 'won' | 'lost' = rawDisputeStatus === 'lost' ? 'lost' : 'won';

    // Resolve target status using state machine helper
    const preDisputeStatus = payment.preDisputeStatus as PaymentStatus | null;
    if (!preDisputeStatus) {
      this.logger.error({
        message: `ALERT: Dispute closed but pre_dispute_status is null for payment ${payment.id}. Cannot resolve.`,
        level: 'ALERT',
        paymentId: payment.id,
      });
      return;
    }

    const targetStatus = resolveDisputeStatus(outcome, preDisputeStatus);

    if (!canTransition(currentStatus, targetStatus)) {
      this.logger.error({
        message: `ALERT: Cannot transition from ${currentStatus} to ${targetStatus} for dispute resolution. Dropping event.`,
        level: 'ALERT',
        paymentId: payment.id,
        currentStatus,
        targetStatus,
      });
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: targetStatus,
          preDisputeStatus: null, // Clear pre_dispute_status after resolution
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          eventType: 'charge.dispute.closed',
          previousStatus: currentStatus,
          newStatus: targetStatus,
          amount: dispute.amount as number,
          source: PaymentEventSource.WEBHOOK,
          stripeEventId: event.id as string,
          createdBy: 'stripe_webhook',
          metadata: event as Prisma.InputJsonValue,
        },
      });
    });

    const auditAction = outcome === 'won' ? 'dispute_won' : 'dispute_lost';

    await this.auditService.createLog(this.prisma, {
      userId: null,
      action: auditAction,
      resourceType: 'Payment',
      resourceId: payment.id,
      metadata: {
        outcome,
        preDisputeStatus,
        targetStatus,
        disputeReason: reason,
        stripeEventId: event.id,
      },
    });

    if (outcome === 'lost') {
      this.logger.error({
        message: `ALERT: Dispute LOST for payment ${payment.id}. Transitioning to CHARGEBACK_LOST.`,
        level: 'ALERT',
        paymentId: payment.id,
        preDisputeStatus,
      });
    } else {
      this.logger.log({
        message: `Dispute WON for payment ${payment.id}. Restoring to ${preDisputeStatus}.`,
        paymentId: payment.id,
        preDisputeStatus,
        transition: `${currentStatus} -> ${targetStatus}`,
      });
    }
  }
}
