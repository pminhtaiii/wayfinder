import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Booking, BookingStatus, Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { FlightSnapshot } from '@shared/booking-types';
import {
  BookingCreatedEvent,
  BookingEventPublisherService,
  TransactionEventContext,
} from '@/domain-events';

function isSnapshotRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOptionalStringField(record: Record<string, unknown>, field: string): boolean {
  return record[field] === undefined || typeof record[field] === 'string';
}

function hasOptionalOrderField(record: Record<string, unknown>, field: string): boolean {
  const value = record[field];
  return (
    value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  );
}

function isSnapshotAirport(value: unknown): boolean {
  if (!isSnapshotRecord(value)) return false;
  return (
    typeof value.iataCode === 'string' &&
    typeof value.name === 'string' &&
    typeof value.city === 'string' &&
    hasOptionalStringField(value, 'terminal') &&
    hasOptionalStringField(value, 'gate')
  );
}

function isSnapshotSegment(value: unknown): boolean {
  if (!isSnapshotRecord(value) || !isSnapshotRecord(value.airline)) return false;
  return (
    typeof value.flightNumber === 'string' &&
    typeof value.departureAt === 'string' &&
    typeof value.arrivalAt === 'string' &&
    typeof value.duration === 'string' &&
    typeof value.airline.name === 'string' &&
    typeof value.airline.iataCode === 'string' &&
    hasOptionalStringField(value.airline, 'logoUrl') &&
    isSnapshotAirport(value.departureAirport) &&
    isSnapshotAirport(value.arrivalAirport) &&
    hasOptionalStringField(value, 'aircraftType') &&
    hasOptionalStringField(value, 'supplierSegmentId') &&
    hasOptionalOrderField(value, 'sliceOrder') &&
    hasOptionalOrderField(value, 'segmentOrder') &&
    hasOptionalOrderField(value, 'globalOrder')
  );
}

function isNeutralFlightSnapshot(value: unknown): value is FlightSnapshot {
  if (!isSnapshotRecord(value) || !Array.isArray(value.segments) || value.segments.length === 0) {
    return false;
  }
  return (
    typeof value.totalDuration === 'string' &&
    typeof value.cabinClass === 'string' &&
    typeof value.stops === 'number' &&
    Number.isInteger(value.stops) &&
    value.stops >= 0 &&
    hasOptionalStringField(value, 'baggageAllowance') &&
    hasOptionalStringField(value, 'fareClass') &&
    value.segments.every(isSnapshotSegment)
  );
}

export async function createBooking(
  prisma: PrismaService,
  publisher: BookingEventPublisherService,
  userId: string,
  bookingId: string,
  bookingIntentId: string,
  paymentId?: string,
  context?: TransactionEventContext,
  flightSnapshot?: FlightSnapshot,
): Promise<Booking> {
  const client = context ? context.tx : prisma;

  const intent = await client.bookingIntent.findUnique({
    where: { id: bookingIntentId },
  });
  if (!intent) {
    throw new NotFoundException('Booking intent not found');
  }
  if (intent.userId !== userId) {
    throw new ForbiddenException('You do not own this booking intent');
  }

  const existingByIntent = await client.booking.findUnique({
    where: { bookingIntentId },
  });
  if (existingByIntent) {
    if (existingByIntent.userId !== userId) {
      throw new ForbiddenException('You do not own this booking');
    }
    if (existingByIntent.id !== bookingId) {
      const existingById = await client.booking.findUnique({
        where: { id: bookingId },
      });
      if (existingById && existingById.bookingIntentId !== bookingIntentId) {
        throw new BadRequestException(
          'Booking ID is already associated with a different booking intent',
        );
      }
    }
    if (!existingByIntent.paymentId && paymentId) {
      return await client.booking.update({
        where: { id: existingByIntent.id },
        data: { paymentId },
      });
    }
    return existingByIntent;
  }

  const existingById = await client.booking.findUnique({
    where: { id: bookingId },
  });
  if (existingById) {
    if (existingById.userId !== userId) {
      throw new ForbiddenException('You do not own this booking');
    }
    if (existingById.bookingIntentId !== bookingIntentId) {
      throw new BadRequestException(
        'Booking ID is already associated with a different booking intent',
      );
    }
    if (!existingById.paymentId && paymentId) {
      return await client.booking.update({
        where: { id: existingById.id },
        data: { paymentId },
      });
    }
    return existingById;
  }

  const snapshotToStore =
    flightSnapshot ??
    (isNeutralFlightSnapshot(intent.rawOfferSnapshot) ? intent.rawOfferSnapshot : undefined);

  let created: Booking;
  try {
    created = await client.booking.create({
      data: {
        id: bookingId,
        userId,
        bookingIntentId,
        totalAmount: intent.confirmedPrice.toString(),
        currency: intent.currency,
        status: BookingStatus.PROCESSING,
        paymentId: paymentId || null,
        ...(snapshotToStore
          ? { flightSnapshot: snapshotToStore as unknown as Prisma.InputJsonValue }
          : {}),
        version: 1,
      },
    });
  } catch (e: unknown) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const fallbackById = await prisma.booking.findUnique({
        where: { id: bookingId },
      });
      if (fallbackById) {
        if (fallbackById.userId !== userId) {
          throw new ForbiddenException('You do not own this booking');
        }
        if (fallbackById.bookingIntentId !== bookingIntentId) {
          throw new BadRequestException(
            'Booking ID is already associated with a different booking intent',
          );
        }
        if (!fallbackById.paymentId && paymentId) {
          return await prisma.booking.update({
            where: { id: fallbackById.id },
            data: { paymentId },
          });
        }
        return fallbackById;
      }

      const fallbackByIntent = await prisma.booking.findUnique({
        where: { bookingIntentId },
      });
      if (fallbackByIntent) {
        if (fallbackByIntent.userId !== userId) {
          throw new ForbiddenException('You do not own this booking');
        }
        if (!fallbackByIntent.paymentId && paymentId) {
          return await prisma.booking.update({
            where: { id: fallbackByIntent.id },
            data: { paymentId },
          });
        }
        return fallbackByIntent;
      }
    }
    throw e;
  }

  const createdEvent = new BookingCreatedEvent({
    bookingId: created.id,
    eventId: randomUUID(),
    sourceVersion: created.version ?? 1,
    status: created.status,
    timestamp: new Date(),
  });

  if (context) {
    context.events.push(createdEvent);
  } else {
    await publisher.publish([createdEvent]);
  }

  return created;
}
