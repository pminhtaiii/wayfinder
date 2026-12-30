import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { BookingStatus, RefundStatus } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  CancellationStatusResponseDto,
  parseSupplierCancellationQuoteId,
} from './cancellation.types';

export async function readCancellationStatus(
  prisma: PrismaService,
  bookingId: string,
  userId: string,
): Promise<CancellationStatusResponseDto> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      cancellationRefundObligation: {
        include: {
          refunds: {
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          },
        },
      },
    },
  });

  if (!booking) {
    throw new NotFoundException('Booking not found');
  }
  if (booking.userId !== userId) {
    throw new ForbiddenException('You do not have access to this booking');
  }

  const obligation = booking.cancellationRefundObligation;
  const refunds = obligation?.refunds ?? [];
  const isZeroValueObligation = obligation?.totalAmount === 0;
  const refundedAmount = refunds
    .filter((refund) => refund.status === RefundStatus.SUCCEEDED)
    .reduce((total, refund) => total + refund.amount, 0);
  const isFulfilled =
    obligation != null
      ? !isZeroValueObligation && refundedAmount >= obligation.totalAmount
      : booking.status === BookingStatus.CANCELLED_AND_REFUNDED;

  const selectHighestPriority = <
    T extends {
      status: RefundStatus;
      updatedAt: Date;
      id: string;
    },
  >(
    candidates: T[],
    priority: Partial<Record<RefundStatus, number>>,
  ): T | undefined => {
    const matching = candidates.filter((c) => priority[c.status] !== undefined);
    if (matching.length === 0) {
      return undefined;
    }
    return [...matching].sort((left, right) => {
      const priorityDifference =
        (priority[left.status] ?? Number.MAX_SAFE_INTEGER) -
        (priority[right.status] ?? Number.MAX_SAFE_INTEGER);
      if (priorityDifference !== 0) {
        return priorityDifference;
      }

      const updatedAtDifference = right.updatedAt.getTime() - left.updatedAt.getTime();
      return updatedAtDifference !== 0 ? updatedAtDifference : right.id.localeCompare(left.id);
    })[0];
  };

  const activeRefund = selectHighestPriority(refunds, {
    [RefundStatus.REFUND_PROCESSING]: 0,
    [RefundStatus.REFUND_RETRY_SCHEDULED]: 1,
    [RefundStatus.REFUND_PENDING]: 2,
  });
  const terminalRefund = selectHighestPriority(refunds, {
    [RefundStatus.REFUND_FAILED_NEEDS_ATTENTION]: 0,
    [RefundStatus.FAILED]: 1,
  });
  const projectedRefund =
    isFulfilled || isZeroValueObligation ? undefined : (activeRefund ?? terminalRefund);
  const refundStatus: RefundStatus | 'NOT_REQUIRED' | null = isZeroValueObligation
    ? 'NOT_REQUIRED'
    : isFulfilled
      ? RefundStatus.SUCCEEDED
      : (projectedRefund?.status ?? (obligation ? RefundStatus.REFUND_PENDING : null));

  let escalationMessage: string | null = null;
  if (refundStatus === RefundStatus.REFUND_FAILED_NEEDS_ATTENTION) {
    const updatedAt = projectedRefund?.updatedAt ?? booking.updatedAt;
    const hoursElapsed = (Date.now() - updatedAt.getTime()) / (1000 * 60 * 60);
    if (hoursElapsed < 48) {
      escalationMessage =
        'Refund is taking longer than expected. Our team is reviewing \u2014 no action needed.';
    } else {
      escalationMessage = 'Refund requires attention. Please contact support.';
    }
  }

  return {
    bookingId: booking.id,
    bookingStatus: booking.status,
    cancellationDeadline: booking.cancellationDeadline?.toISOString() ?? null,
    airlineRefundAmount: booking.airlineRefundAmount?.toString() ?? null,
    customerRefundAmount: booking.customerRefundAmount?.toString() ?? null,
    duffelCancellationQuoteId: parseSupplierCancellationQuoteId(booking.supplierCancellationQuoteId)
      .quoteId,
    refundStatus,
    retryCount: projectedRefund?.retryCount ?? null,
    nextRetryAt: projectedRefund?.nextRetryAt?.toISOString() ?? null,
    lastErrorCode: projectedRefund?.lastErrorCode ?? null,
    escalationMessage,
  };
}
