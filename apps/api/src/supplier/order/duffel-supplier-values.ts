import { HttpException, HttpStatus } from '@nestjs/common';
import { flightTime, validChronology } from './duffel-flight-time';
import {
  PortInvocationControl,
  ProviderEvidenceSource,
  ProviderObservationProvenance,
  SupplierInvocationControl,
} from '@/payment-fulfillment/ports';

export type UnknownRecord = Record<string, unknown>;

export function isSupplierControl(
  control?: PortInvocationControl,
): control is SupplierInvocationControl {
  return typeof control === 'object' && control !== null && !Array.isArray(control);
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

export function readString(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function readNullableString(record: UnknownRecord, key: string): string | null | undefined {
  if (!(key in record)) {
    return undefined;
  }
  const value = record[key];
  return value === null ? null : typeof value === 'string' ? value : undefined;
}

export function readErrorStatus(error: unknown): number | undefined {
  const record = asRecord(error);
  return typeof record?.status === 'number' ? record.status : undefined;
}

export function readErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return readString(asRecord(error) ?? {}, 'message') ?? fallback;
}

export function isValidDecimalAmount(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.trim() !== value) return false;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return false;
  const num = Number(value);
  return Number.isFinite(num) && num > 0;
}

export function isValidNonNegativeDecimalAmount(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.trim() !== value) return false;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return false;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0;
}

export function isValidCurrency(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.trim() !== value) return false;
  return /^[A-Z]{3}$/.test(value);
}

export function toScaledBigInt(amount: string, targetDecimals: number): bigint {
  const trimmed = amount.trim();
  const dotIndex = trimmed.indexOf('.');
  const intPart = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  const fracPart = dotIndex === -1 ? '' : trimmed.slice(dotIndex + 1);
  if (fracPart.length > targetDecimals) {
    throw new Error(`Fractional part ${fracPart} exceeds target decimals ${targetDecimals}`);
  }
  const paddedFrac = fracPart.padEnd(targetDecimals, '0');
  return BigInt(intPart) * 10n ** BigInt(targetDecimals) + BigInt(paddedFrac || '0');
}

export function safeAddDecimal(
  base: string,
  additions: Array<{ amount: string; quantity: number }>,
): string {
  const parts: string[] = [
    base,
    ...additions.map((a: { amount: string; quantity: number }): string => a.amount),
  ];
  let maxDecimals = 0;
  for (const p of parts) {
    const dot = p.indexOf('.');
    if (dot !== -1) {
      maxDecimals = Math.max(maxDecimals, p.length - dot - 1);
    }
  }

  let sumScaled = toScaledBigInt(base, maxDecimals);
  for (const a of additions) {
    const itemScaled = toScaledBigInt(a.amount, maxDecimals);
    sumScaled += itemScaled * BigInt(a.quantity);
  }

  if (maxDecimals === 0) {
    return sumScaled.toString();
  }

  const isNegative = sumScaled < 0n;
  const absVal = isNegative ? -sumScaled : sumScaled;
  const str = absVal.toString().padStart(maxDecimals + 1, '0');
  const whole = str.slice(0, str.length - maxDecimals);
  const frac = str.slice(str.length - maxDecimals);
  return `${isNegative ? '-' : ''}${whole}.${frac}`;
}

export function buildProvenance(
  source: ProviderEvidenceSource,
  control?: PortInvocationControl,
  rawStatus?: string | null,
  preparedAttemptId?: string,
): ProviderObservationProvenance {
  return {
    provider: 'DUFFEL',
    source,
    observedAt: new Date(),
    attemptId: preparedAttemptId ?? control?.attemptId,
    operationId: control?.operationId,
    claimFence: control?.claimFence,
    rawStatus: rawStatus ?? undefined,
  };
}

export function validateOfferItinerary(offerRecord: UnknownRecord): unknown[] {
  const offerSlices = Array.isArray(offerRecord.slices) ? offerRecord.slices : [];
  if (offerSlices.length === 0) {
    throw new HttpException(
      {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Duffel fresh offer missing authoritative slices',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
  for (let sIdx = 0; sIdx < offerSlices.length; sIdx++) {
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
    for (let segIdx = 0; segIdx < offerSegments.length; segIdx++) {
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

      if (
        !expectedOrigin ||
        !expectedDest ||
        expectedOrigin.trim().length === 0 ||
        expectedDest.trim().length === 0
      ) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing authoritative airport codes',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const expectedDeparting = readString(offerSegRec, 'departing_at');
      if (!expectedDeparting || expectedDeparting.trim().length === 0) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing departure time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const depTime = flightTime(expectedDeparting);
      if (!depTime) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment departure time is invalid',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }

      const expectedArriving = readString(offerSegRec, 'arriving_at');
      if (!expectedArriving || expectedArriving.trim().length === 0) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment missing arrival time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      const arrTime = flightTime(expectedArriving);
      if (!arrTime) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment arrival time is invalid',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      if (!validChronology(depTime, arrTime)) {
        throw new HttpException(
          {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Duffel fresh offer segment arrival time precedes departure time',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
    }
  }
  return offerSlices;
}
