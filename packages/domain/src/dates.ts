/** Local calendar dates are YYYY-MM-DD strings. Lexical order equals chronological order. */
export type LocalDate = string;

const DAY_MS = 86_400_000;

function toUtc(date: LocalDate): number {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y as number, (m as number) - 1, d as number);
}

export function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(toUtc(date) + days * DAY_MS).toISOString().slice(0, 10);
}

export function diffDays(from: LocalDate, to: LocalDate): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}

/** 0 = Sunday ... 6 = Saturday */
export function dayOfWeek(date: LocalDate): number {
  return new Date(toUtc(date)).getUTCDay();
}

/** Nights of a stay. The departure date is exclusive. */
export function eachNight(checkIn: LocalDate, checkOut: LocalDate): LocalDate[] {
  const nights = diffDays(checkIn, checkOut);
  if (nights <= 0) throw new RangeError(`check-out ${checkOut} must be after check-in ${checkIn}`);
  return Array.from({ length: nights }, (_, i) => addDays(checkIn, i));
}

export function overlaps(aFrom: LocalDate, aTo: LocalDate, bFrom: LocalDate, bTo: LocalDate): boolean {
  return aFrom < bTo && bFrom < aTo;
}

export function maxDate(a: LocalDate, b: LocalDate): LocalDate {
  return a > b ? a : b;
}

export function minDate(a: LocalDate, b: LocalDate): LocalDate {
  return a < b ? a : b;
}

export function isLocalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const utc = toUtc(value);
  return !Number.isNaN(utc) && new Date(utc).toISOString().slice(0, 10) === value;
}

function localParts(instant: Date, timeZone: string): { date: LocalDate; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

/** The instant a local date and HH:MM occurs in a zone. Corrects once for the zone's offset at that moment. */
export function instantInZone(date: LocalDate, time: string, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const wanted = Date.UTC(y as number, (m as number) - 1, d as number, hour as number, minute as number);
  const offsetAt = (instant: number) => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(instant));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute')) - instant;
  };
  return new Date(wanted - offsetAt(wanted - offsetAt(wanted)));
}

export function localDateInZone(instant: Date, timeZone: string): LocalDate {
  return localParts(instant, timeZone).date;
}

/** Calendar date adjusted for the property's cutover: before the cutover, it is still "yesterday". */
export function businessDateFor(instant: Date, timeZone: string, cutoverTime: string): LocalDate {
  const { date, time } = localParts(instant, timeZone);
  return time < cutoverTime.slice(0, 5) ? addDays(date, -1) : date;
}
