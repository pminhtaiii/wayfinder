import type { PrismaClient } from '@prisma/client';
import { find } from 'geo-tz';

export function airportZone(latitude: number, longitude: number): string | null {
  const zones = find(latitude, longitude);
  return zones.length === 1 ? zones[0] : null;
}

export async function backfillAirportZones(airport: PrismaClient['airport']) {
  // createMany skips existing airports. Use their stored coordinates and keep
  // any manually assigned zone, including one set while the seed is running.
  const missing = await airport.findMany({
    where: { timezone: null },
    select: { iataCode: true, latitude: true, longitude: true },
  });
  const codesByZone = new Map<string, string[]>();
  for (const { iataCode, latitude, longitude } of missing) {
    const zone = airportZone(latitude, longitude);
    if (!zone) continue;
    const codes = codesByZone.get(zone) ?? [];
    codes.push(iataCode);
    codesByZone.set(zone, codes);
  }
  for (const [timezone, codes] of codesByZone) {
    await airport.updateMany({
      where: { timezone: null, iataCode: { in: codes } },
      data: { timezone },
    });
  }
}
