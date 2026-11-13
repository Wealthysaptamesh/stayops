/**
 * Aiosell (aiosell.com), an Indian channel manager. StayOps sends it rates and availability; Aiosell carries them to
 * MakeMyTrip, Goibibo, Booking.com, Agoda, Airbnb and the others, and posts each booking they take back to StayOps.
 * Built from Aiosell's public PMS API documentation (support.aiosell.com, "API Documentation") and tested against a
 * stand-in for it. The documentation leaves open how calls are authenticated, whether date ranges include the end
 * date, and how retries behave, so this sends one date per update and takes its headers from configuration.
 * Passing these tests is not a check against Aiosell itself. See docs/decisions/0008-aiosell.md.
 */
import { createHash } from 'node:crypto';
import type { AvailabilityPush, ChannelAdapter, ChannelCapabilities, InboundRevision, InboundRoom, PublishResult, RatePush } from './channel';
import { decimalToMinor } from './channex';

export interface AiosellOptions {
  /** https://live.aiosell.com/api/v2/cm */
  baseUrl: string;
  /** The path segment Aiosell assigns to a PMS partner (its documentation shows "sample-pms"). */
  partnerId: string;
  /** Whatever authentication Aiosell assigns. Its documentation does not name a scheme. */
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

type Reply = { ok: true } | { ok: false; error: string };

/** Dates per call. Aiosell documents no limit; this keeps each call small. */
const DATES_PER_CALL = 31;

export class AiosellClient {
  private readonly baseUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: AiosellOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Never throws. A failed call comes back as `ok: false` with a message that names no credential. */
  async post(kind: 'update' | 'update-rates', body: unknown): Promise<Reply> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/${kind}/${encodeURIComponent(this.options.partnerId)}`, {
        method: 'POST',
        headers: { ...this.options.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { ok: false, error: 'Aiosell gave no answer (network error or timeout). It will be retried.' };
    }
    let parsed: { success?: unknown; message?: unknown } = {};
    try {
      parsed = JSON.parse((await res.text()) || '{}') as typeof parsed;
    } catch {
      parsed = {};
    }
    const message = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : undefined;
    if (res.status === 401 || res.status === 403) return { ok: false, error: `Aiosell refused the credentials (${res.status}). Check the Aiosell settings.` };
    if (res.status === 429) return { ok: false, error: 'Aiosell rate limit reached (429). It will be retried.' };
    if (!res.ok) return { ok: false, error: `Aiosell answered ${res.status}${message ? `: ${message}` : ''}` };
    // Aiosell reports the outcome in the body: {"success": true, "message": "... Updated Successfully"}.
    if (parsed.success !== true) return { ok: false, error: `Aiosell refused the update: ${message ?? 'no reason given'}` };
    return { ok: true };
  }
}

/** Groups items by date, in date order, so each date is one update whose range starts and ends on that date. */
function byDate<T extends { date: string }, U>(items: readonly T[], entry: (item: T) => U): Array<{ startDate: string; endDate: string; entries: U[] }> {
  const dates = new Map<string, U[]>();
  for (const item of items) dates.set(item.date, [...(dates.get(item.date) ?? []), entry(item)]);
  return [...dates.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, entries]) => ({ startDate: date, endDate: date, entries }));
}

/** Rupees as Aiosell's examples show them (1749.0). StayOps keeps paise; INR has two decimals. */
const rupees = (paise: number) => paise / 100;

/** One Aiosell hotel, which is one StayOps hotel connection. */
export class AiosellChannelAdapter implements ChannelAdapter {
  readonly provider = 'aiosell';
  readonly simulated = false;

  constructor(
    private readonly client: AiosellClient,
    private readonly hotelCode: string,
  ) {}

  capabilities(): ChannelCapabilities {
    // Aiosell answers "Updated Successfully" but documents no way to learn that a channel applied a value.
    return { rates: true, availability: true, stopSell: true, reservationRevisions: true, confirmsApplied: false, sharedResourceProducts: false };
  }

  /** A stopped date is sent as availability 0, which every channel understands. Updates set values, so a retry is safe. */
  async publishAvailability(items: readonly AvailabilityPush[]): Promise<PublishResult> {
    const updates = byDate(items, (i) => ({ roomCode: i.externalRoomId, available: i.stopSell ? 0 : Math.max(0, i.available) }));
    return this.send('update', updates.map(({ entries, ...range }) => ({ ...range, rooms: entries })));
  }

  async publishRates(items: readonly RatePush[]): Promise<PublishResult> {
    const updates = byDate(items, (i) => ({ roomCode: i.externalRoomId, rateplanCode: i.externalRateId, rate: rupees(i.amountMinor) }));
    return this.send('update-rates', updates.map(({ entries, ...range }) => ({ ...range, rates: entries })));
  }

  private async send(kind: 'update' | 'update-rates', updates: unknown[]): Promise<PublishResult> {
    for (let i = 0; i < updates.length; i += DATES_PER_CALL) {
      const reply = await this.client.post(kind, { hotelCode: this.hotelCode, updates: updates.slice(i, i + DATES_PER_CALL) });
      if (!reply.ok) return { state: 'failed', error: reply.error };
    }
    return { state: 'accepted' };
  }
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
const count = (v: unknown, min: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= min ? v : min);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** An amount as Aiosell sends it (a JSON number in rupees), in paise, exactly. Refuses anything else. */
function paise(value: unknown, currency: string): number {
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`"${String(value)}" is not an amount`);
  return decimalToMinor(String(value), currency);
}

/** Reads one booking Aiosell posted. Throws on anything it cannot read faithfully. */
function read(body: Json, revisionId: string): InboundRevision {
  const action = body.action;
  if (action !== 'book' && action !== 'modify' && action !== 'cancel') throw new Error(`Unknown action "${String(action)}"`);
  const channel = str(body.channel);
  const otaBookingId = str(body.bookingId);
  if (!channel || !otaBookingId) throw new Error('The booking is missing its channel or bookingId');
  const base = { revisionId, bookingId: `${channel}:${otaBookingId}`, otaName: channel, otaReservationCode: otaBookingId };
  if (action === 'cancel') return { ...base, status: 'cancelled', currency: '', guest: { name: 'Guest' }, rooms: [] };

  const amount = obj(body.amount);
  const currency = str(amount.currency) ?? 'INR';
  const checkIn = str(body.checkin);
  const checkOut = str(body.checkout);
  if (!checkIn || !checkOut || !DATE.test(checkIn) || !DATE.test(checkOut)) throw new Error('The booking has no readable checkin or checkout date');
  const guest = obj(body.guest);
  const guestName = [str(guest.firstName), str(guest.lastName)].filter(Boolean).join(' ') || 'Guest';

  let sum = 0;
  const rooms: InboundRoom[] = list(body.rooms).map((entry, i) => {
    const r = obj(entry);
    const roomCode = str(r.roomCode);
    const rateplanCode = str(r.rateplanCode);
    if (!roomCode || !rateplanCode) throw new Error(`Room ${i + 1} has no roomCode or rateplanCode`);
    const nightsMinor: Record<string, number> = {};
    for (const night of list(r.prices).map(obj)) {
      const date = str(night.date);
      if (!date || !DATE.test(date)) throw new Error(`Room ${i + 1} has a price without a readable date`);
      nightsMinor[date] = paise(night.sellRate, currency);
      sum += nightsMinor[date];
    }
    const occupancy = obj(r.occupancy);
    return { key: String(i), externalRoomId: roomCode, externalRateId: rateplanCode, checkIn, checkOut, adults: count(occupancy.adults, 1), children: count(occupancy.children, 0), guestName: str(r.guestName) ?? guestName, nightsMinor };
  });
  if (!rooms.length) throw new Error('The booking lists no rooms');

  // Aiosell gives one total before tax, one after, and the tax between them. Nightly prices that add up to the total
  // after tax already contain it; prices that add up to the total before tax do not. Anything else goes to a person.
  const tax = amount.tax === undefined || amount.tax === null ? 0 : paise(amount.tax, currency);
  if (tax > 0) {
    const after = paise(amount.amountAfterTax, currency);
    const before = paise(amount.amountBeforeTax, currency);
    if (sum === after) for (const room of rooms) room.pricesIncludeTax = true;
    else if (sum !== before) throw new Error(`The nightly prices (${sum}) add up to neither the total before tax (${before}) nor after tax (${after})`);
  }
  const email = str(guest.email);
  const phone = str(guest.phone);
  return { ...base, status: action === 'modify' ? 'modified' : 'new', currency, guest: { name: guestName, ...(email ? { email } : {}), ...(phone ? { phone } : {}) }, rooms };
}

/**
 * Reads the body of one reservation post from Aiosell. Aiosell sends no revision ID, so a delivery is identified by the
 * hash of its exact body: a repeated delivery is recognised and stored once, and any change is a new revision.
 * A booking that cannot be read comes back with `problem` set, so it goes to a person instead of being lost; the
 * guest's address is left out of what is kept for that person.
 */
export function aiosellRevision(rawBody: string): InboundRevision {
  const revisionId = `aiosell:${createHash('sha256').update(rawBody).digest('hex').slice(0, 32)}`;
  let body: Json;
  try {
    body = obj(JSON.parse(rawBody));
  } catch {
    return { revisionId, bookingId: 'unknown', status: 'new', currency: '', otaName: null, otaReservationCode: null, guest: { name: 'Guest' }, rooms: [], problem: 'The body is not JSON' };
  }
  try {
    return read(body, revisionId);
  } catch (err) {
    const { guest, ...rest } = body;
    const g = obj(guest);
    return {
      revisionId,
      bookingId: `${str(body.channel) ?? 'unknown'}:${str(body.bookingId) ?? 'unknown'}`,
      status: 'new',
      currency: str(obj(body.amount).currency) ?? '',
      otaName: str(body.channel) ?? null,
      otaReservationCode: str(body.bookingId) ?? null,
      guest: { name: [str(g.firstName), str(g.lastName)].filter(Boolean).join(' ') || 'Guest' },
      rooms: [],
      problem: (err as Error).message,
      raw: { ...rest, guest: { firstName: g.firstName, lastName: g.lastName } },
    };
  }
}
