// A Duffel wall clock belongs to its airport. Use a UTC calendar for validation
// and equality only. Two different airports' clocks cannot establish chronology.
export function flightTime(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(
    value,
  );
  if (!match) return null;
  const wall = match[1];
  const calendar = new Date(wall + 'Z');
  if (
    !Number.isFinite(calendar.getTime()) ||
    !calendar.toISOString().startsWith(wall.slice(0, 19))
  ) {
    return null;
  }
  const local = !match[2];
  const time = local ? calendar.getTime() : Date.parse(value);
  return Number.isFinite(time) ? { local, time } : null;
}

export function sameFlightTime(expected: string, actual: string): boolean {
  const left = flightTime(expected);
  const right = flightTime(actual);
  return !!left && !!right && left.local === right.local && left.time === right.time;
}

export function validChronology(
  departure: ReturnType<typeof flightTime>,
  arrival: ReturnType<typeof flightTime>,
): boolean {
  if (!departure || !arrival) return false;
  return departure.local || arrival.local || arrival.time > departure.time;
}
