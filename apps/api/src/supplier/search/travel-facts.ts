import type { FlightTravelFacts } from './flight-search.port';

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

export function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function getTravelFacts(offer: unknown): FlightTravelFacts {
  if (!isUnknownRecord(offer) || !Array.isArray(offer.slices)) {
    return { travelScope: null, tripCompletionDate: null };
  }

  let travelScope: FlightTravelFacts['travelScope'] = 'DOMESTIC';
  let latestArrival: string | null = null;
  const slices: readonly unknown[] = offer.slices;

  for (const slice of slices) {
    if (!isUnknownRecord(slice) || !Array.isArray(slice.segments)) continue;
    const segments: readonly unknown[] = slice.segments;

    for (const segment of segments) {
      if (!isUnknownRecord(segment)) continue;
      const origin = isUnknownRecord(segment.origin) ? segment.origin : null;
      const destination = isUnknownRecord(segment.destination) ? segment.destination : null;
      const originCountry = origin?.iata_country_code ?? origin?.countryCode ?? null;
      const destinationCountry =
        destination?.iata_country_code ?? destination?.countryCode ?? null;

      if (
        typeof originCountry === 'string' &&
        originCountry &&
        typeof destinationCountry === 'string' &&
        destinationCountry &&
        originCountry !== destinationCountry
      ) {
        travelScope = 'INTERNATIONAL';
      }

      const arrivalRaw = segment.arriving_at ?? segment.arrivalDate ?? segment.arrivingAt;
      if (typeof arrivalRaw !== 'string') continue;

      const arrivalDate = arrivalRaw.slice(0, 10);
      if (isValidDateOnly(arrivalDate) && (!latestArrival || arrivalDate > latestArrival)) {
        latestArrival = arrivalDate;
      }
    }
  }

  return {
    travelScope,
    tripCompletionDate: latestArrival,
  };
}

export function extractLocalHour(isoDateTime: string | null | undefined): number | null {
  if (!isoDateTime || !isValidIsoDateTime(isoDateTime)) return null;
  const match = isoDateTime.match(/T(\d{2}):/i);
  if (!match) return null;
  const hour = parseInt(match[1], 10);
  return !isNaN(hour) && hour >= 0 && hour <= 23 ? hour : null;
}
