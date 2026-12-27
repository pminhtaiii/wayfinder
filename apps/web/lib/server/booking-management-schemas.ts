import 'server-only';
import { z } from 'zod';

export const RawBookingListResponseSchema = z
  .object({
    bookings: z
      .unknown()
      .transform((value) => (Array.isArray(value) ? value : []))
      .pipe(z.array(z.record(z.string(), z.unknown())))
      .default([]),
    pagination: z
      .object({
        page: z.number().optional().catch(undefined),
        limit: z.number().optional().catch(undefined),
        total: z.number().optional().catch(undefined),
        totalPages: z.number().optional().catch(undefined),
      })
      .passthrough()
      .optional()
      .catch(undefined),
  })
  .passthrough();

// Upstream objects can be sparse. Zod 4 requires even unknown-valued keys by
// default, so allow omissions here and validate the mapped views separately.
export const RawBookingDetailResponseSchema = z
  .object({
    id: z.unknown(),
    status: z.unknown(),
    totalAmount: z.unknown(),
    currency: z.unknown(),
    departureAt: z.unknown(),
    arrivalAt: z.unknown(),
    createdAt: z.unknown(),
    updatedAt: z.unknown(),
    flightSnapshot: z.unknown(),
    currentItinerary: z.unknown(),
    itinerary: z.unknown(),
    passengers: z.unknown(),
    passengerSnapshot: z.unknown(),
    bookingIntent: z.unknown(),
    ancillarySummary: z.unknown(),
    cancellation: z.unknown(),
    cancellationDeadline: z.unknown(),
    cancellationRefundable: z.unknown(),
    airlineRefundAmount: z.unknown(),
    customerRefundAmount: z.unknown(),
    payment: z.unknown(),
    paymentStatus: z.unknown(),
    offerId: z.unknown(),
    pnrReference: z.unknown(),
    failureReason: z.unknown(),
    disruption: z.unknown(),
  })
  .partial()
  .passthrough();

export const RawCancellationStatusResponseSchema = z
  .object({
    bookingId: z.unknown(),
    bookingStatus: z.unknown(),
    cancellationDeadline: z.unknown(),
    airlineRefundAmount: z.unknown(),
    customerRefundAmount: z.unknown(),
    refundStatus: z.unknown(),
    nextRetryAt: z.unknown(),
    escalationMessage: z.unknown(),
  })
  .partial()
  .passthrough();

export const RawCancellationQuoteResponseSchema = z
  .object({
    bookingId: z.unknown(),
    quoteId: z.unknown(),
    refundAmount: z.unknown(),
    currency: z.unknown(),
    expiresAt: z.unknown(),
    refundable: z.unknown(),
    cancellationDeadline: z.unknown(),
    refundTo: z.unknown(),
    nonRefundableAncillaryAmount: z.unknown(),
    nonRefundableAncillaryCurrency: z.unknown(),
  })
  .partial()
  .passthrough();

export const RawCancellationResultResponseSchema = z
  .object({
    bookingId: z.unknown(),
    bookingStatus: z.unknown(),
    cancellationStatus: z.unknown(),
    refundStatus: z.unknown(),
    refundAmount: z.unknown(),
    nextRetryAt: z.unknown(),
  })
  .partial()
  .passthrough();

export const RawItineraryRevisionsResponseSchema = z
  .object({
    items: z.unknown(),
    revisions: z.unknown(),
    page: z.unknown(),
    limit: z.unknown(),
    total: z.unknown(),
    totalPages: z.unknown(),
  })
  .partial()
  .passthrough();
