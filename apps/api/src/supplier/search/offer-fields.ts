import * as crypto from 'crypto';
import { DuffelOffer, DuffelSlice } from '@/duffel/duffel.types';

export type DuffelOfferConditions = {
  refund_before_departure?: {
    allowed: boolean;
    penalty_amount?: string | null;
    penalty_currency?: string | null;
  } | null;
  change_before_departure?: {
    allowed: boolean;
    penalty_amount?: string | null;
    penalty_currency?: string | null;
  } | null;
};

export type ExtendedDuffelSlice = DuffelSlice & {
  fare_brand_name?: string | null;
};

export type ExtendedDuffelOffer = DuffelOffer & {
  expires_at?: string | null;
  conditions?: DuffelOfferConditions | null;
  slices: ExtendedDuffelSlice[];
};

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function isValidIsoDateTime(isoDateTime: string | null | undefined): boolean {
  if (!isoDateTime || typeof isoDateTime !== 'string') return false;
  const match = isoDateTime.match(
    /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3])(?::?[0-5]\d)?|14(?::?00)?))?$/i,
  );
  if (!match) return false;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  const daysInMonth = getDaysInMonth(year, month);
  if (day < 1 || day > daysInMonth) {
    return false;
  }

  return true;
}

export function extractLocalHour(isoDateTime: string | null | undefined): number | null {
  if (!isValidIsoDateTime(isoDateTime)) return null;
  const match = (isoDateTime as string).match(/T(\d{2}):/i);
  if (!match) return null;
  const hour = parseInt(match[1], 10);
  return !isNaN(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

export function capitalize(str: string | null | undefined): string | null {
  if (!str) return null;
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

export function normalizePassengerType(rawType?: unknown): 'ADULT' | 'CHILD' | 'INFANT' {
  if (!rawType || typeof rawType !== 'string') return 'ADULT';
  const lower = rawType.trim().toLowerCase();
  if (lower.startsWith('child')) return 'CHILD';
  if (lower.startsWith('infant')) return 'INFANT';
  return 'ADULT';
}

export function normalizeCabinClass(
  rawCabin?: string | null,
): 'economy' | 'premium_economy' | 'business' | 'first' {
  if (!rawCabin) return 'economy';
  const lower = rawCabin.trim().toLowerCase();
  if (lower === 'premium_economy' || lower === 'business' || lower === 'first') {
    return lower;
  }
  return 'economy';
}

export function extractCarrierInfo(
  carrier: { readonly iata_code?: string | null; readonly name?: string | null } | undefined | null,
  carrierCodesSet: Set<string>,
  carrierCodes: string[],
  carrierNamesByCode: Record<string, string>,
): void {
  if (!carrier?.iata_code) return;
  const code = carrier.iata_code.trim().toUpperCase();
  if (!code) return;

  if (!carrierCodesSet.has(code)) {
    carrierCodesSet.add(code);
    carrierCodes.push(code);
  }
  if (carrier.name && !carrierNamesByCode[code]) {
    carrierNamesByCode[code] = carrier.name.trim();
  }
}

export function parseISO8601Duration(durationStr: string | null | undefined): number {
  if (!durationStr) return 0;
  const regex = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
  const matches = durationStr.match(regex);
  if (!matches) return 0;
  const days = parseInt(matches[1] || '0', 10);
  const hours = parseInt(matches[2] || '0', 10);
  const minutes = parseInt(matches[3] || '0', 10);
  return days * 1440 + hours * 60 + minutes;
}

export function generateDeterministicUUID(input: string): string {
  const hash = crypto.createHash('sha256').update(input).digest('hex');
  return [
    hash.substring(0, 8),
    hash.substring(8, 12),
    '4' + hash.substring(13, 16),
    '8' + hash.substring(17, 20),
    hash.substring(20, 32),
  ].join('-');
}
