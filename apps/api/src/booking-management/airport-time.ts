import type { Prisma } from '@prisma/client';
import type { PrismaService } from '@/prisma/prisma.service';

const localTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

// A local clock reading can map to zero instants (spring gap), one, or two
// (fall overlap). Keep the wall time and attach only a uniquely verified offset.
export function airportTime(value: string, zone?: string | null): string | null {
  if (!localTime.test(value)) return value;
  if (!zone || /^[+-]/.test(zone)) return null;
  const wall = Date.parse(value + 'Z');
  if (!Number.isFinite(wall) || !new Date(wall).toISOString().startsWith(value.slice(0, 19))) {
    return null;
  }
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
  } catch {
    return null;
  }
  const offsetAt = (instant: number) => {
    const label = format.formatToParts(instant).find((part) => part.type === 'timeZoneName')?.value;
    return label === 'GMT' ? '+00:00' : label?.match(/^GMT([+-]\d{2}:\d{2})$/)?.[1];
  };
  const day = 86400000;
  const offsets = new Set([offsetAt(wall - day), offsetAt(wall), offsetAt(wall + day)]);
  const matches = [...offsets].filter(
    (offset) => offset && offsetAt(Date.parse(value + offset)) === offset,
  );
  return matches.length === 1 ? value + matches[0] : null;
}

function record(value: unknown): value is Prisma.JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function code(airport: unknown): string {
  return record(airport) && typeof airport.iataCode === 'string' ? airport.iataCode : '';
}

export async function detailTimes(
  prisma: PrismaService,
  snapshot: Prisma.JsonValue,
  departureAt: Date | null,
) {
  const original = { flightSnapshot: snapshot, departureAt, complete: true };
  if (!record(snapshot) || !Array.isArray(snapshot.segments)) return original;
  const codes = new Set<string>();
  for (const segment of snapshot.segments) {
    if (!record(segment)) continue;
    if (typeof segment.departureAt === 'string' && localTime.test(segment.departureAt)) {
      codes.add(code(segment.departureAirport));
    }
    if (typeof segment.arrivalAt === 'string' && localTime.test(segment.arrivalAt)) {
      codes.add(code(segment.arrivalAirport));
    }
  }
  if (!codes.size) return original;
  codes.delete('');
  const airports = codes.size
    ? await prisma.airport.findMany({
        where: { iataCode: { in: [...codes] } },
        select: { iataCode: true, timezone: true },
      })
    : [];
  const zones = new Map(airports.map((airport) => [airport.iataCode, airport.timezone]));
  let complete = true;
  const segments = snapshot.segments.map((segment, index) => {
    if (!record(segment)) return segment;
    const result = { ...segment };
    for (const side of ['departure', 'arrival'] as const) {
      const field = side + 'At';
      const value = segment[field];
      if (typeof value !== 'string' || !localTime.test(value)) continue;
      const resolved = airportTime(value, zones.get(code(segment[side + 'Airport'])));
      if (index === 0 && side === 'departure') departureAt = resolved ? new Date(resolved) : null;
      if (resolved) result[field] = resolved;
      else complete = false;
    }
    return result;
  });
  return { flightSnapshot: { ...snapshot, segments }, departureAt, complete };
}
