import { HttpException, HttpStatus } from '@nestjs/common';
import { CreateOrderInput, CreateOrderOutcome } from '@/payment-fulfillment/ports';
import { asRecord, readString, UnknownRecord } from './duffel-supplier-values';
import { redactDuffelOrder } from './duffel-supplier-evidence';

export function verifyOrder(
  rawOrder: unknown,
  input: CreateOrderInput,
  requireLinkage: boolean,
  calculatedTotalAmount: string | undefined,
  totalCurrency: string | undefined,
  preparedPassengers: Array<Record<string, unknown>>,
  offerSlices: unknown[],
): CreateOrderOutcome {
  const rawOrderRecord = asRecord(rawOrder);
  if (!rawOrderRecord) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Failed to create Duffel order: malformed order response',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const orderId = readString(rawOrderRecord, 'id');
  if (!orderId || orderId.trim().length === 0) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Failed to create Duffel order: missing order ID',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const bookingReference =
    readString(rawOrderRecord, 'booking_reference') ??
    readString(rawOrderRecord, 'bookingReference');
  if (!bookingReference || bookingReference.trim().length === 0) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Failed to create Duffel order: missing booking reference',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const paymentStatus = asRecord(rawOrderRecord.payment_status);
  if (!paymentStatus || paymentStatus.awaiting_payment !== false) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order payment is unconfirmed or awaiting payment',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const orderMeta = asRecord(rawOrderRecord.metadata);
  if (requireLinkage) {
    if (!orderMeta) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order missing metadata linkage',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const returnedIntent = readString(orderMeta, 'bookingIntentId');
    if (!returnedIntent || returnedIntent !== input.metadata.bookingIntentId) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order booking intent mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const returnedPayment = readString(orderMeta, 'paymentId');
    if (!returnedPayment || returnedPayment !== input.metadata.paymentId) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order payment ID mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  const returnedAmount = readString(rawOrderRecord, 'total_amount');
  const returnedCurrency = readString(rawOrderRecord, 'total_currency');
  if (!returnedAmount || !calculatedTotalAmount || returnedAmount !== calculatedTotalAmount) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order total amount missing or mismatch',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
  if (!returnedCurrency || !totalCurrency || returnedCurrency !== totalCurrency) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order total currency missing or mismatch',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const orderPassengers = Array.isArray(rawOrderRecord.passengers) ? rawOrderRecord.passengers : [];
  if (orderPassengers.length !== input.passengers.length) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order passenger count mismatch',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }

  const preparedPassengersList = Array.isArray(preparedPassengers) ? preparedPassengers : [];
  for (let i = 0; i < input.passengers.length; i++) {
    const expected = input.passengers[i];
    const prepared = asRecord(preparedPassengersList[i]);
    if (!expected) continue;
    const expectedSupplierId = prepared ? readString(prepared, 'id') : undefined;
    if (!expectedSupplierId) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel prepared passenger ID missing',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const actual = orderPassengers
      .map(asRecord)
      .find(
        (p: UnknownRecord | null): boolean =>
          p !== null && readString(p, 'id') === expectedSupplierId,
      );
    if (!actual) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger malformed or missing expected provider passenger ID',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    const expectedType = (
      expected.type ??
      (prepared ? readString(prepared, 'type') : undefined) ??
      ''
    )
      .trim()
      .toLowerCase();
    const actualType = (readString(actual, 'type') ?? '').trim().toLowerCase();
    if (!actualType || !expectedType) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger type mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const normExpected = expectedType === 'infant' ? 'infant_without_seat' : expectedType;
    const normActual = actualType === 'infant' ? 'infant_without_seat' : actualType;
    if (normExpected !== normActual) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger type mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    const expectedGiven = (
      expected.givenName ??
      expected.firstName ??
      expected.given_name ??
      ''
    ).trim();
    const actualGiven = (
      readString(actual, 'given_name') ??
      readString(actual, 'firstName') ??
      ''
    ).trim();
    if (!actualGiven || expectedGiven.toLowerCase() !== actualGiven.toLowerCase()) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger identity mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    const expectedFamily = (
      expected.familyName ??
      expected.lastName ??
      expected.family_name ??
      ''
    ).trim();
    const actualFamily = (
      readString(actual, 'family_name') ??
      readString(actual, 'lastName') ??
      ''
    ).trim();
    if (!actualFamily || expectedFamily.toLowerCase() !== actualFamily.toLowerCase()) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger identity mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    const rawBorn = expected.born_on || expected.bornOn || expected.dateOfBirth;
    const expectedBorn = (
      rawBorn instanceof Date
        ? rawBorn.toISOString().split('T')[0]
        : typeof rawBorn === 'string'
          ? rawBorn.split('T')[0]
          : ''
    )?.trim();
    const actualBorn = (readString(actual, 'born_on') ?? '').trim();
    if (expectedBorn && (!actualBorn || expectedBorn !== actualBorn)) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order passenger date of birth mismatch',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  const orderSlices = Array.isArray(rawOrderRecord.slices) ? rawOrderRecord.slices : [];
  if (orderSlices.length === 0) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order missing slices/itinerary',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
  if (offerSlices.length === 0) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel fresh offer missing authoritative slices',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
  if (orderSlices.length !== offerSlices.length) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel order slice count mismatches fresh offer',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
  for (let sIdx = 0; sIdx < orderSlices.length; sIdx++) {
    const sliceRec = asRecord(orderSlices[sIdx]);
    if (!sliceRec) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order slice malformed',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const segments = Array.isArray(sliceRec.segments) ? sliceRec.segments : [];
    if (segments.length === 0) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order slice missing segments',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const offerSliceRec = asRecord(offerSlices[sIdx]);
    if (!offerSliceRec) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel fresh offer slice malformed',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    const offerSegments = Array.isArray(offerSliceRec.segments) ? offerSliceRec.segments : [];
    if (offerSegments.length === 0) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel fresh offer slice missing authoritative segments',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    if (segments.length !== offerSegments.length) {
      throw new HttpException(
        {
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Duffel order segment count mismatches fresh offer',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      const segRec = asRecord(segments[segIdx]);
      if (!segRec || Object.keys(segRec).length === 0) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment malformed or empty',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const offerSegRec = asRecord(offerSegments[segIdx]);
      if (!offerSegRec) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment malformed',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const offerOrigin = asRecord(offerSegRec.origin);
      const offerDest = asRecord(offerSegRec.destination);
      const expectedOrigin = offerOrigin ? readString(offerOrigin, 'iata_code') : undefined;
      const expectedDest = offerDest ? readString(offerDest, 'iata_code') : undefined;

      if (!expectedOrigin || !expectedDest) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing authoritative airport codes',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const actualOrigin = asRecord(segRec.origin);
      const actualDest = asRecord(segRec.destination);
      const actualOriginCode = actualOrigin ? readString(actualOrigin, 'iata_code') : undefined;
      const actualDestCode = actualDest ? readString(actualDest, 'iata_code') : undefined;

      if (!actualOriginCode || actualOriginCode !== expectedOrigin) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment origin mismatches fresh offer',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      if (!actualDestCode || actualDestCode !== expectedDest) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment destination mismatches fresh offer',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const expectedDeparting = readString(offerSegRec, 'departing_at');
      if (!expectedDeparting) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing departure time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const actualDeparting = readString(segRec, 'departing_at');
      if (!actualDeparting) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment missing departure time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const expDate = new Date(expectedDeparting).toISOString();
      const actDate = new Date(actualDeparting).toISOString();
      if (expDate !== actDate) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment departure time mismatches fresh offer',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const expectedArriving = readString(offerSegRec, 'arriving_at');
      if (!expectedArriving) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing arrival time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const actualArriving = readString(segRec, 'arriving_at');
      if (!actualArriving) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment missing arrival time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const actArrTime = new Date(actualArriving).getTime();
      if (Number.isNaN(actArrTime)) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment arrival time is invalid',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const expArrDate = new Date(expectedArriving).toISOString();
      const actArrDate = new Date(actualArriving).toISOString();
      if (expArrDate !== actArrDate) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel order segment arrival time mismatches fresh offer',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
    }
  }

  const redactedEvidence = redactDuffelOrder(rawOrder);

  return {
    orderId,
    bookingReference,
    evidence: redactedEvidence,
  };
}
