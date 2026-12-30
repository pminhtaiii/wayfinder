import type { PrismaClient } from '@prisma/client';
import { airportZone, backfillAirportZones } from '../../prisma/seed/airport-zones';
import { airportTime } from './airport-time';

it('seeds zones that resolve offset-free flight times at each airport', () => {
  const local = '2026-07-10T12:00:00';
  expect(airportTime(local, airportZone(37.619, -122.375))).toBe(local + '-07:00');
  expect(airportTime(local, airportZone(40.64, -73.779))).toBe(local + '-04:00');
});

it('backfills only missing zones and batches airports in the same zone', async () => {
  const airport = {
    findMany: jest.fn().mockResolvedValue([
      { iataCode: 'SFO', latitude: 37.619, longitude: -122.375 },
      { iataCode: 'LAX', latitude: 33.943, longitude: -118.408 },
    ]),
    updateMany: jest.fn(),
  };
  await backfillAirportZones(airport as unknown as PrismaClient['airport']);
  expect(airport.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { timezone: null } }),
  );
  expect(airport.updateMany).toHaveBeenCalledTimes(1);
  expect(airport.updateMany).toHaveBeenCalledWith({
    where: { timezone: null, iataCode: { in: ['SFO', 'LAX'] } },
    data: { timezone: 'America/Los_Angeles' },
  });
});
