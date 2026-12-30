import { airportTime } from './airport-time';

it.each<[string, string | null, string | null]>([
  ['2026-01-02T12:00:00', 'America/Los_Angeles', '2026-01-02T12:00:00-08:00'],
  ['2026-07-02T12:00:00', 'America/Los_Angeles', '2026-07-02T12:00:00-07:00'],
  ['2026-07-02T12:00:00.123', 'Asia/Kathmandu', '2026-07-02T12:00:00.123+05:45'],
  ['2026-07-02T12:00:00', 'UTC', '2026-07-02T12:00:00+00:00'],
  ['2026-07-02T12:00:00Z', null, '2026-07-02T12:00:00Z'],
  ['2026-11-01T01:30:00-07:00', 'America/Los_Angeles', '2026-11-01T01:30:00-07:00'],
  ['2026-11-01T01:30:00', 'America/Los_Angeles', null],
  ['2026-03-08T02:30:00', 'America/Los_Angeles', null],
  ['2026-02-30T12:00:00', 'America/New_York', null],
  ['2026-07-02T12:00:00', 'Unknown/Zone', null],
  ['2026-07-02T12:00:00', null, null],
])('resolves %s in %s only with an unambiguous offset', (time, zone, expected) => {
  expect(airportTime(time, zone)).toBe(expected);
});
