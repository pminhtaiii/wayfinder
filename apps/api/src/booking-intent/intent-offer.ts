import { HttpException, HttpStatus } from '@nestjs/common';
import { PassengerType } from '@prisma/client';
import {
  type FlightSearchPort,
  type FlightOfferPassenger,
} from '@/supplier/search/flight-search.port';

export async function fetchLiveOffer(
  flightSearchPort: FlightSearchPort,
  duffelOfferId: string,
  timeoutMs: number = 4500,
): Promise<{
  totalAmount: string;
  currency: string;
  offerExpiresAt: Date | null;
  raw: unknown;
  passengers: readonly FlightOfferPassenger[];
}> {
  let supplierRequestPending = true;
  try {
    const offer = await flightSearchPort.getOfferById(duffelOfferId, timeoutMs);
    supplierRequestPending = false;

    if (
      !offer ||
      !offer.totalAmount ||
      typeof offer.totalAmount !== 'string' ||
      isNaN(Number(offer.totalAmount)) ||
      Number(offer.totalAmount) <= 0
    ) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Failed to confirm live offer pricing',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    return {
      totalAmount: offer.totalAmount,
      currency: offer.currency || 'USD',
      offerExpiresAt: offer.offerExpiresAt ? new Date(offer.offerExpiresAt) : null,
      raw: offer.rawSupplierPayload,
      passengers: offer.passengers ?? [],
    };
  } catch (error: unknown) {
    if (
      error instanceof HttpException &&
      typeof error.getResponse() === 'object' &&
      error.getResponse() !== null &&
      'code' in (error.getResponse() as Record<string, unknown>)
    ) {
      const res = error.getResponse() as Record<string, unknown>;
      if (
        res.code === 'UPSTREAM_UNAVAILABLE' ||
        res.code === 'UPSTREAM_TIMEOUT' ||
        res.code === 'OFFER_EXPIRED' ||
        res.code === 'UPSTREAM_RATE_LIMITED'
      ) {
        throw error;
      }
    }

    const status =
      error instanceof HttpException
        ? error.getStatus()
        : typeof (error as Record<string, unknown>)?.status === 'number'
          ? (error as { status: number }).status
          : typeof (error as Record<string, unknown>)?.statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : undefined;

    const message =
      error instanceof Error
        ? error.message
        : typeof (error as Record<string, unknown>)?.message === 'string'
          ? (error as { message: string }).message
          : '';

    const name = error instanceof Error ? error.name : '';

    const isTimeout =
      status === 504 ||
      name.toLowerCase().includes('timeout') ||
      message.toLowerCase().includes('timeout') ||
      message.toLowerCase().includes('timed out') ||
      (error as Record<string, unknown>)?.code === 'DUFFEL_TIMEOUT';

    if (isTimeout) {
      throw new HttpException(
        {
          code: 'UPSTREAM_TIMEOUT',
          message: 'Timed out while confirming live offer pricing',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    const supplierCode = (error as Record<string, unknown>)?.code;
    const isExpired =
      status === 404 ||
      status === 410 ||
      supplierCode === 'OFFER_EXPIRED' ||
      supplierCode === 'offer_expired' ||
      supplierCode === 'not_found' ||
      (supplierRequestPending && /not found|expired|gone|no longer available/i.test(message));

    if (isExpired) {
      throw new HttpException(
        {
          code: 'OFFER_EXPIRED',
          message: 'Offer no longer available',
        },
        HttpStatus.GONE,
      );
    }

    if (status === 429) {
      throw new HttpException(
        {
          code: 'UPSTREAM_RATE_LIMITED',
          message: 'API rate limit exceeded',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (error instanceof HttpException) {
      throw error;
    }

    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Failed to confirm live offer pricing',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}

export function extractSupplierPassengerIds(
  supplierPassengers: readonly FlightOfferPassenger[],
  passengers: readonly { type: PassengerType }[],
): string[] {
  const remaining = supplierPassengers.map((passenger) => {
    if (
      !passenger ||
      typeof passenger !== 'object' ||
      typeof passenger.supplierPassengerId !== 'string' ||
      passenger.supplierPassengerId.length === 0 ||
      (passenger.type !== 'ADULT' && passenger.type !== 'CHILD' && passenger.type !== 'INFANT')
    ) {
      return null;
    }
    return { id: passenger.supplierPassengerId, type: passenger.type };
  });

  if (remaining.some((passenger) => passenger === null)) {
    throw new HttpException(
      { code: 'UPSTREAM_UNAVAILABLE', message: 'Offer passenger identities are unavailable' },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const validSupplierPassengers = remaining.filter((passenger) => passenger !== null);
  const mappedPassengerIds: string[] = [];
  for (const passenger of passengers) {
    const index = validSupplierPassengers.findIndex((supplier) => supplier.type === passenger.type);
    if (index < 0) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Offer passenger identities do not match the booking intent',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    mappedPassengerIds.push(validSupplierPassengers.splice(index, 1)[0].id);
  }

  return mappedPassengerIds;
}
