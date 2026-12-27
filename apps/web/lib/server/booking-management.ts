import 'server-only';
import { z } from 'zod';
import {
  BookingDetailViewSchema,
  BookingListViewSchema,
  CancellationQuoteViewSchema,
  CancellationResultViewSchema,
  CancellationStatusViewSchema,
  ItineraryRevisionViewSchema,
  type BookingDetailView,
  type BookingListView,
  type BookingManagementOutcome,
  type CancellationQuoteView,
  type CancellationResultView,
  type CancellationStatusView,
  type ItineraryRevisionView,
} from '@shared/types/booking-management.types';
import { backendClient, type TransportResult } from './backend-client';
import {
  RawBookingListResponseSchema,
  RawBookingDetailResponseSchema,
  RawCancellationStatusResponseSchema,
  RawCancellationQuoteResponseSchema,
  RawCancellationResultResponseSchema,
  RawItineraryRevisionsResponseSchema,
} from './booking-management-schemas';
import { formatMoneyAmount, mapDetail, mapListItem, mapSegment } from './booking-management-views';

export type BookingTab = 'upcoming' | 'past';

function handleTransportFailure<T>(
  result: Exclude<TransportResult<unknown>, { ok: true }>,
  operationSignInMessage: string,
): BookingManagementOutcome<T> {
  if (result.kind === 'http') {
    if (result.status === 401) {
      return outcomeFailure('UNAUTHENTICATED', 'Please sign in to continue.', false);
    }
    if (result.status === 403) {
      return outcomeFailure('FORBIDDEN', 'You do not have access to this booking.', false);
    }
    if (result.status === 404) {
      return outcomeFailure('NOT_FOUND', 'We could not find this booking.', false);
    }
    if (result.status === 409) {
      return outcomeFailure('STALE_REVISION', 'A newer change exists and must be reviewed.', false);
    }
    if (result.status === 400 || result.status === 422) {
      const extractedMessage: unknown =
        typeof result.body === 'object' && result.body !== null
          ? Reflect.get(result.body, 'message')
          : undefined;
      const message =
        typeof extractedMessage === 'string'
          ? extractedMessage
          : 'Invalid request. Please check your details and try again.';
      return outcomeFailure('INVALID_COMMAND', message, false);
    }
    return unavailableOutcomeFailure();
  }

  if (result.cause === 'missing_token') {
    return outcomeFailure('UNAUTHENTICATED', operationSignInMessage, false);
  }

  return unavailableOutcomeFailure();
}

/**
 * Lists user bookings filtered by tab and paginated.
 */
export async function listBookings(
  tab: BookingTab,
  page: number,
  limit: number,
): Promise<BookingManagementOutcome<BookingListView>> {
  if (tab !== 'upcoming' && tab !== 'past') {
    return outcomeFailure(
      'INVALID_COMMAND',
      'Invalid booking tab. Must be "upcoming" or "past".',
      false,
    );
  }

  const validPage = Number.isInteger(page) && page >= 1 ? page : 1;
  const validLimit = Number.isInteger(limit) && limit >= 1 ? limit : 10;

  const result = await backendClient.request<z.output<typeof RawBookingListResponseSchema>>(
    `/api/bookings?tab=${encodeURIComponent(tab)}&page=${validPage}&limit=${validLimit}`,
    RawBookingListResponseSchema,
    { method: 'GET' },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to view bookings.');
  }

  try {
    const raw = result.data;
    const rawBookings = raw.bookings;
    const mappedBookings = rawBookings.map(mapListItem);

    const pagination = {
      page: typeof raw.pagination?.page === 'number' ? raw.pagination.page : validPage,
      limit: typeof raw.pagination?.limit === 'number' ? raw.pagination.limit : validLimit,
      total:
        typeof raw.pagination?.total === 'number' ? raw.pagination.total : mappedBookings.length,
      totalPages:
        typeof raw.pagination?.totalPages === 'number'
          ? raw.pagination.totalPages
          : Math.ceil(mappedBookings.length / validLimit),
    };

    const validated = BookingListViewSchema.safeParse({
      bookings: mappedBookings,
      tab,
      pagination,
    });

    if (!validated.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Booking list returned an invalid response. Please try again.',
        true,
      );
    }

    return { ok: true, data: validated.data };
  } catch {
    return unavailableOutcomeFailure();
  }
}

/**
 * Retrieves detailed information for a specific booking.
 */
export async function getBookingDetail(
  bookingId: string,
): Promise<BookingManagementOutcome<BookingDetailView>> {
  if (!bookingId || typeof bookingId !== 'string' || bookingId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID is required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}`,
    RawBookingDetailResponseSchema,
    { method: 'GET' },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to view booking details.');
  }

  try {
    const mapped = mapDetail(result.data);
    const validated = BookingDetailViewSchema.safeParse(mapped);

    if (!validated.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Booking details returned an invalid response. Please try again.',
        true,
      );
    }

    return { ok: true, data: validated.data };
  } catch {
    return unavailableOutcomeFailure();
  }
}

/**
 * Retrieves cancellation status for a booking.
 */
export async function getCancellationStatus(
  bookingId: string,
): Promise<BookingManagementOutcome<CancellationStatusView>> {
  if (!bookingId || typeof bookingId !== 'string' || bookingId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID is required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/cancellation`,
    RawCancellationStatusResponseSchema,
    { method: 'GET' },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to view cancellation status.');
  }

  try {
    const raw = result.data;
    const mapped = {
      bookingId: String(raw.bookingId ?? bookingId),
      bookingStatus: String(raw.bookingStatus ?? ''),
      cancellationDeadline:
        typeof raw.cancellationDeadline === 'string' ? raw.cancellationDeadline : null,
      airlineRefundAmount: raw.airlineRefundAmount != null ? String(raw.airlineRefundAmount) : null,
      customerRefundAmount:
        raw.customerRefundAmount != null ? String(raw.customerRefundAmount) : null,
      refundStatus: raw.refundStatus != null ? String(raw.refundStatus) : null,
      nextRetryAt: typeof raw.nextRetryAt === 'string' ? raw.nextRetryAt : null,
      escalationMessage: typeof raw.escalationMessage === 'string' ? raw.escalationMessage : null,
    };

    const validated = CancellationStatusViewSchema.safeParse(mapped);
    if (!validated.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Cancellation status returned an invalid response. Please try again.',
        true,
      );
    }

    return { ok: true, data: validated.data };
  } catch {
    return unavailableOutcomeFailure();
  }
}

/**
 * Requests a cancellation quote for a booking.
 */
export async function getCancellationQuote(
  bookingId: string,
): Promise<BookingManagementOutcome<CancellationQuoteView>> {
  if (!bookingId || typeof bookingId !== 'string' || bookingId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID is required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/cancellation/quote`,
    RawCancellationQuoteResponseSchema,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to request a cancellation quote.');
  }

  try {
    const raw = result.data;
    const mapped = {
      bookingId: String(raw.bookingId ?? bookingId),
      quoteId: String(raw.quoteId ?? ''),
      refundAmount: formatMoneyAmount(raw.refundAmount),
      currency: String(raw.currency ?? ''),
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
      refundable: Boolean(raw.refundable),
      ...(raw.cancellationDeadline
        ? { cancellationDeadline: String(raw.cancellationDeadline) }
        : {}),
      ...(raw.refundTo ? { refundTo: String(raw.refundTo) } : {}),
      ...(raw.nonRefundableAncillaryAmount
        ? { nonRefundableAncillaryAmount: String(raw.nonRefundableAncillaryAmount) }
        : {}),
      ...(raw.nonRefundableAncillaryCurrency
        ? { nonRefundableAncillaryCurrency: String(raw.nonRefundableAncillaryCurrency) }
        : {}),
    };

    const validated = CancellationQuoteViewSchema.safeParse(mapped);
    if (!validated.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Cancellation quote returned an invalid response. Please try again.',
        true,
      );
    }

    return { ok: true, data: validated.data };
  } catch {
    return unavailableOutcomeFailure();
  }
}

/**
 * Confirms cancellation of a booking using a valid quote.
 */
export async function cancelBooking(
  bookingId: string,
  quoteId: string,
): Promise<BookingManagementOutcome<CancellationResultView>> {
  if (
    !bookingId ||
    !quoteId ||
    typeof bookingId !== 'string' ||
    typeof quoteId !== 'string' ||
    bookingId.trim().length === 0 ||
    quoteId.trim().length === 0
  ) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID and quote ID are required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/cancellation`,
    RawCancellationResultResponseSchema,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ quoteId: quoteId.trim() }),
    },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to cancel your booking.');
  }

  try {
    const raw = result.data;
    const mapped = {
      bookingId: String(raw.bookingId ?? bookingId),
      bookingStatus: String(raw.bookingStatus ?? ''),
      cancellationStatus: String(raw.cancellationStatus ?? ''),
      refundStatus: String(raw.refundStatus ?? ''),
      refundAmount: formatMoneyAmount(raw.refundAmount),
      ...(raw.nextRetryAt ? { nextRetryAt: String(raw.nextRetryAt) } : {}),
    };

    const validated = CancellationResultViewSchema.safeParse(mapped);
    if (!validated.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Cancellation result returned an invalid response. Please try again.',
        true,
      );
    }

    return { ok: true, data: validated.data };
  } catch {
    return unavailableOutcomeFailure();
  }
}

/**
 * Acknowledges a disruption revision for a booking.
 */
export async function acknowledgeDisruption(
  bookingId: string,
  revisionId?: string,
): Promise<BookingManagementOutcome<{ ok: true }>> {
  if (!bookingId || typeof bookingId !== 'string' || bookingId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID is required.', false);
  }

  if (!revisionId || typeof revisionId !== 'string' || revisionId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Revision ID is required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/disruptions/${encodeURIComponent(revisionId.trim())}/acknowledge`,
    z.void(),
    {
      method: 'POST',
      responseMode: 'none',
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to acknowledge disruption.');
  }

  return { ok: true, data: { ok: true } };
}

/**
 * Accepts a disruption revision for a booking.
 */
export async function acceptDisruption(
  bookingId: string,
  revisionId: string,
): Promise<BookingManagementOutcome<{ ok: true }>> {
  if (
    !bookingId ||
    !revisionId ||
    typeof bookingId !== 'string' ||
    typeof revisionId !== 'string' ||
    bookingId.trim().length === 0 ||
    revisionId.trim().length === 0
  ) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID and revision ID are required.', false);
  }

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/disruptions/${encodeURIComponent(revisionId.trim())}/accept`,
    z.void(),
    {
      method: 'POST',
      responseMode: 'none',
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to accept disruption.');
  }

  return { ok: true, data: { ok: true } };
}

/**
 * Retrieves the paginated itinerary revisions for a booking.
 */
export async function getItineraryRevisions(
  bookingId: string,
  page?: number,
  limit?: number,
): Promise<
  BookingManagementOutcome<{
    revisions: ItineraryRevisionView[];
    totalPages: number;
    total: number;
    page: number;
    limit: number;
  }>
> {
  if (!bookingId || typeof bookingId !== 'string' || bookingId.trim().length === 0) {
    return outcomeFailure('INVALID_COMMAND', 'Booking ID is required.', false);
  }

  const validPage = typeof page === 'number' && page >= 1 ? page : 1;
  const validLimit = typeof limit === 'number' && limit >= 1 ? limit : 5;

  const result = await backendClient.request(
    `/api/bookings/${encodeURIComponent(bookingId.trim())}/disruptions?page=${validPage}&limit=${validLimit}`,
    RawItineraryRevisionsResponseSchema,
    { method: 'GET' },
  );

  if (!result.ok) {
    return handleTransportFailure(result, 'Please sign in to view itinerary history.');
  }

  try {
    const raw = result.data;
    const rawItems = Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.revisions)
        ? raw.revisions
        : [];

    const mappedRevisions = rawItems.map((item) => {
      const it = item;
      const rawSegs = Array.isArray(it.segments) ? it.segments : [];
      return {
        revisionId: String(it.revisionId ?? it.id ?? ''),
        version: Math.max(1, typeof it.version === 'number' ? it.version : 1),
        observedAt:
          typeof it.observedAt === 'string'
            ? it.observedAt
            : new Date(Number(it.observedAt) || Date.now()).toISOString(),
        isMaterial: Boolean(it.isMaterial),
        materialReasons: Array.isArray(it.materialReasons) ? it.materialReasons.map(String) : [],
        segments: rawSegs.map(mapSegment),
      };
    });

    const validatedRevisions = z.array(ItineraryRevisionViewSchema).safeParse(mappedRevisions);
    if (!validatedRevisions.success) {
      return outcomeFailure(
        'UPSTREAM_UNAVAILABLE',
        'Itinerary revisions returned an invalid response. Please try again.',
        true,
      );
    }

    const total = typeof raw.total === 'number' ? raw.total : validatedRevisions.data.length;
    const paginationPage = typeof raw.page === 'number' ? raw.page : validPage;
    const paginationLimit = typeof raw.limit === 'number' ? raw.limit : validLimit;
    const totalPages =
      typeof raw.totalPages === 'number' ? raw.totalPages : Math.ceil(total / paginationLimit);

    return {
      ok: true,
      data: {
        revisions: validatedRevisions.data,
        page: paginationPage,
        limit: paginationLimit,
        total,
        totalPages,
      },
    };
  } catch {
    return unavailableOutcomeFailure();
  }
}

// ---------------------------------------------------------------------------
// Helpers & Internal Mapping
// ---------------------------------------------------------------------------

function outcomeFailure<T = never>(
  reason: Extract<BookingManagementOutcome<T>, { ok: false }>['reason'],
  message: string,
  retryable: boolean,
): BookingManagementOutcome<T> {
  return { ok: false, reason, message, retryable };
}

function unavailableOutcomeFailure<T = never>(): BookingManagementOutcome<T> {
  return outcomeFailure(
    'UPSTREAM_UNAVAILABLE',
    'Booking service is temporarily unavailable. Please try again.',
    true,
  );
}

/**
 * Maps raw backend DTO or mock scenario object into a strongly-typed BookingDetailView.
 */
export function mapBookingDetail(item: Record<string, unknown>): BookingDetailView {
  return mapDetail(item);
}
