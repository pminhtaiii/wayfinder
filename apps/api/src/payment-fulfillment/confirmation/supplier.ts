import {
  ConflictException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { BookingFailureReason } from '@prisma/client';
import type { BookingPassengerFinalValidatorService } from '@/booking-intent/booking-passenger-final-validator.service';
import type { TransactionEventContext } from '@/domain-events';
import { enforceTransition } from '@/payment/payment-state-machine';
import type { EphemeralPassenger, FulfillmentGatewayPort } from '../ports';
import { writeConfirmation } from './types';
import { BookingConfirmation, ConfirmationServices, describeError, isOwnershipLost } from './types';

// Map interface shapes to implicit index signatures for Prisma without changing the evidence.
type JsonShape<T> = { [K in keyof T]: JsonShape<T[K]> };

async function failBeforeOrder(
  services: ConfirmationServices,
  request: BookingConfirmation,
  bookingIntent: { id: string; paymentAttemptCount: number },
): Promise<string> {
  const { payment, control, userId, bookingId } = request;
  try {
    await services.paymentGateway.voidHold(payment.stripePaymentIntentId, control);
  } catch (voidError: unknown) {
    if (isOwnershipLost(voidError)) {
      throw voidError;
    }
    const voidErr = describeError(voidError);
    services.logger.error(
      `[executeConfirmPayment] Payment gateway voidHold failed before order creation: ${voidErr.message}`,
      voidErr.stack,
    );
  }

  const previousPaymentStatus = payment.status;
  enforceTransition(previousPaymentStatus, 'CANCELLED');
  const nextBookingStatus =
    bookingIntent.paymentAttemptCount < 2 ? 'AWAITING_PAYMENT' : 'CANCELLED';

  let eventContext: TransactionEventContext | undefined;
  await writeConfirmation(services, request, async (tx) => {
    eventContext = services.publisher ? services.publisher.createContext(tx) : { tx, events: [] };
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: 'CANCELLED' },
    });
    await tx.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType: 'payment_cancelled',
        previousStatus: previousPaymentStatus,
        newStatus: 'CANCELLED',
        amount: payment.amount,
        source: 'API',
        createdBy: userId,
      },
    });
    await tx.bookingIntent.update({
      where: { id: bookingIntent.id },
      data: { status: nextBookingStatus },
    });
    await services.bookingLifecycleService.updateToFailed(
      bookingId,
      BookingFailureReason.SYSTEM_ERROR,
      undefined,
      undefined,
      undefined,
      tx,
      eventContext,
    );
  });
  if (eventContext && eventContext.events.length > 0 && services.publisher) {
    await services.publisher.publish(eventContext.events);
  }

  return nextBookingStatus;
}

export async function createSupplierOrder(
  services: ConfirmationServices,
  request: BookingConfirmation,
  validator?: BookingPassengerFinalValidatorService,
  traceContext?: { traceId?: string; correlationId?: string },
): Promise<void> {
  const { payment, control, ownership: currentOwnership, userId } = request;
  const idempotencyKey = currentOwnership.key;
  const bookingIntent = await services.prisma.bookingIntent.findUnique({
    where: { id: payment.bookingIntentId },
    include: { passengers: true },
  });

  if (!bookingIntent) {
    throw new NotFoundException('Booking intent not found');
  }

  const servicesMap = new Map<string, number>();
  if (payment.ancillarySelection) {
    for (const seat of payment.ancillarySelection.seatSelections) {
      servicesMap.set(seat.serviceId, (servicesMap.get(seat.serviceId) ?? 0) + 1);
    }
    for (const baggage of payment.ancillarySelection.baggageSelections) {
      servicesMap.set(
        baggage.serviceId,
        (servicesMap.get(baggage.serviceId) ?? 0) + baggage.quantity,
      );
    }
  }
  const selectedServices = Array.from(servicesMap.entries()).map(([serviceId, quantity]) => ({
    serviceId,
    quantity,
  }));

  let passengersToOrder: EphemeralPassenger[];
  if (validator) {
    try {
      const ephemeralPassengers = validator.validateAndMapPassengers(bookingIntent, {
        traceId: traceContext?.traceId,
        correlationId: traceContext?.correlationId,
      });
      passengersToOrder = ephemeralPassengers;

      await services.auditService.createLog(services.prisma, {
        userId,
        action: 'final_passenger_validation_succeeded',
        resourceType: 'BookingIntent',
        resourceId: bookingIntent.id,
        metadata: {
          paymentId: payment.id,
          passengerCount: bookingIntent.passengers.length,
        },
        traceId: traceContext?.traceId,
        correlationId: traceContext?.correlationId,
      });
    } catch (validationError: unknown) {
      const error = describeError(validationError);
      const responseObj =
        validationError instanceof HttpException ? validationError.getResponse() : null;
      const reasonCode =
        typeof responseObj === 'object' &&
        responseObj !== null &&
        'code' in responseObj &&
        typeof responseObj.code === 'string'
          ? responseObj.code
          : 'FINAL_PASSENGER_VALIDATION_FAILED';
      const status =
        validationError instanceof HttpException
          ? validationError.getStatus()
          : HttpStatus.UNPROCESSABLE_ENTITY;

      services.logger.error(
        `[executeConfirmPayment] Final passenger validation failed for booking intent ${bookingIntent.id}: ${error.message}`,
        error.stack,
      );

      await services.auditService.createLog(services.prisma, {
        userId,
        action: 'final_passenger_validation_failed',
        resourceType: 'BookingIntent',
        resourceId: bookingIntent.id,
        metadata: {
          reasonCode,
          intentId: bookingIntent.id,
          paymentId: payment.id,
          passengerCount: bookingIntent.passengers.length,
        },
        traceId: traceContext?.traceId,
        correlationId: traceContext?.correlationId,
      });

      const nextBookingStatus = await failBeforeOrder(services, request, bookingIntent);
      const failureResponse = {
        success: false,
        error: `Passenger validation failed: ${
          typeof responseObj === 'object' && responseObj !== null && 'message' in responseObj
            ? responseObj.message
            : error.message || 'Validation failed'
        }. Payment hold released.`,
        code: reasonCode,
        bookingStatus: nextBookingStatus,
      };
      await services.idempotency.completeSagaKeyAtomic(currentOwnership, status, failureResponse);

      throw new HttpException(failureResponse, status);
    }
  } else {
    passengersToOrder = bookingIntent.passengers.map((p) => {
      const mapped: EphemeralPassenger = {
        id: p.id,
        givenName: p.givenName ?? undefined,
        familyName: p.familyName ?? undefined,
        title: p.title ?? undefined,
        email: p.email ?? undefined,
        phoneNumber: p.phoneNumber ?? undefined,
        type: p.type ?? undefined,
        dateOfBirth: p.dateOfBirth ?? undefined,
        gender: p.gender ?? undefined,
        middleName: p.middleName ?? undefined,
        phoneCountryCode: p.phoneCountryCode ?? undefined,
        nationality: p.nationality ?? undefined,
        passportNumber: p.passportNumber ?? undefined,
        passportExpiry: p.passportExpiry ?? undefined,
        travelerProfileId: p.travelerProfileId ?? undefined,
        duffelPassengerId: p.supplierPassengerId ?? undefined,
        documentType: p.documentType ?? undefined,
        issuingCountry: p.issuingCountry ?? undefined,
      };
      return mapped;
    });
  }

  const recheckedPayment = await services.prisma.payment.findUnique({
    where: { id: payment.id },
    include: {
      bookingIntent: true,
      ancillarySelection: {
        include: {
          seatSelections: true,
          baggageSelections: true,
        },
      },
    },
  });

  if (!recheckedPayment) {
    throw new InternalServerErrorException(
      'Payment-bound ancillary selection could not be recovered',
    );
  }

  const orderPayment = recheckedPayment;
  const hasAncillaryBinding = payment.ancillarySelectionId !== null;
  const hasExactBoundSelection =
    orderPayment.ancillarySelectionId === payment.ancillarySelectionId &&
    orderPayment.ancillarySelectionVersion === payment.ancillarySelectionVersion &&
    (hasAncillaryBinding
      ? orderPayment.ancillarySelection?.id === payment.ancillarySelectionId &&
        orderPayment.ancillarySelection.version === payment.ancillarySelectionVersion &&
        orderPayment.ancillarySelection.status === 'PAYMENT_BOUND'
      : orderPayment.ancillarySelection === null);

  if (!hasExactBoundSelection) {
    throw new InternalServerErrorException(
      'Payment-bound ancillary selection could not be recovered',
    );
  }

  let orderOutcome: Awaited<ReturnType<FulfillmentGatewayPort['createOrder']>>;
  try {
    const input = {
      offerId: bookingIntent.supplierOfferId,
      passengers: passengersToOrder,
      services: selectedServices.length > 0 ? selectedServices : undefined,
      metadata: {
        bookingIntentId: bookingIntent.id,
        paymentId: payment.id,
      },
      idempotencyKey,
    };
    orderOutcome = request.enrolled
      ? await request.enrolled.order(input)
      : await services.fulfillmentGateway.createOrder(input, control);
  } catch (fulfillmentError: unknown) {
    if (request.enrolled || isOwnershipLost(fulfillmentError)) {
      throw fulfillmentError;
    }

    const error = describeError(fulfillmentError);
    services.logger.error(
      `[executeConfirmPayment] Fulfillment order booking failed: ${error.message}`,
      error.stack,
    );

    const nextBookingStatus = await failBeforeOrder(services, request, bookingIntent);
    const failureResponse = {
      success: false,
      error: `Duffel booking failed: ${error.message || 'Unknown error'}. Payment hold released.`,
      bookingStatus: nextBookingStatus,
    };
    await services.idempotency.completeSagaKeyAtomic(
      currentOwnership,
      HttpStatus.BAD_GATEWAY,
      failureResponse,
    );

    throw new HttpException(failureResponse, HttpStatus.BAD_GATEWAY);
  }

  const evidence: JsonShape<typeof orderOutcome.evidence> = orderOutcome.evidence;
  await services.idempotency.assertOwned(currentOwnership);
  await writeConfirmation(services, request, async (tx) => {
    const currentPayment = await tx.payment.findUnique({ where: { id: payment.id } });
    if (currentPayment?.status !== 'AUTHORIZED') {
      throw new ConflictException(`Payment ${payment.id} status is no longer AUTHORIZED`);
    }
    await tx.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType: 'duffel_order_created',
        previousStatus: 'AUTHORIZED',
        newStatus: 'AUTHORIZED',
        amount: payment.amount,
        source: 'API',
        metadata: evidence,
        createdBy: userId,
      },
    });
  });

  await services.idempotency.advanceSagaCheckpoint(currentOwnership, 'duffel_order_created');
}
