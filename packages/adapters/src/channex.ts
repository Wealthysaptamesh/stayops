/**
 * Channex (channex.io), a channel manager built for property-management systems. StayOps sends rates and
 * availability to it and reads bookings from it; Channex carries them to Booking.com, Expedia, Airbnb, Agoda,
 * MakeMyTrip and the others. Built from Channex's documentation (docs.channex.io) and tested against a stand-in for
 * its API. Passing those tests is not Channex certification: that needs their 14 test cases on staging.
 * See docs/decisions/0007-channex.md.
 */
import type { AvailabilityPush, ChannelAdapter, ChannelCapabilities, InboundRevision, InboundRoom, PublishResult, RatePush } from './channel';

export interface ChannexOptions {
  /** https://staging.channex.io/api/v1 or https://app.channex.io/api/v1 */
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

type Reply = { ok: true; status: number; body: Record<string, unknown> } | { ok: false; status: number; error: string };

/** Errors Channex returns look like `{"errors": {"code", "title", "details"}}`. */
function describeError(status: number, body: unknown): string {
  const errors = (body as { errors?: { title?: string; code?: string; details?: unknown } } | null)?.errors;
  const details = errors?.details ? ` ${JSON.stringify(errors.details)}` : '';
  return `Channex answered ${status}${errors?.title ? ` ${errors.title}` : ''}${details}`;
}

export class ChannexClient {
  private readonly baseUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ChannexOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Never throws. A failed call comes back as `ok: false` with a message that names no credential. */
  async send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { 'user-api-key': this.options.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { ok: false, status: 0, error: 'Channex gave no answer (network error or timeout). It will be retried.' };
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }
    if (res.ok) return { ok: true, status: res.status, body: (parsed ?? {}) as Record<string, unknown> };
    if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, error: `Channex refused the API key (${res.status}). Check CHANNEX_API_KEY.` };
    if (res.status === 429) return { ok: false, status: 429, error: `Channex rate limit reached. Retry after ${res.headers.get('retry-after') ?? 'a minute'} seconds.` };
    return { ok: false, status: res.status, error: describeError(res.status, parsed) };
  }
}

/** Creates one Channex object (`POST /<collection>` with `{ <type>: {...} }`) and returns its UUID. Throws on refusal. */
export async function channexCreate(client: ChannexClient, collection: 'properties' | 'room_types' | 'rate_plans', type: 'property' | 'room_type' | 'rate_plan', fields: Record<string, unknown>): Promise<string> {
  const reply = await client.send('POST', `/${collection}`, { [type]: fields });
  if (!reply.ok) throw new Error(`Channex refused to create the ${type.replace('_', ' ')}: ${reply.error}`);
  const id = (reply.body.data as { id?: unknown } | undefined)?.id;
  if (typeof id !== 'string') throw new Error(`Channex created a ${type.replace('_', ' ')} but returned no id`);
  return id;
}

/**
 * Channex allows 10 availability calls and 10 rate calls a minute per property. This keeps a sliding window per
 * property and kind, so an over-eager queue waits here instead of earning a 429.
 */
export class ChannexRateLimiter {
  private readonly calls = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now, private readonly perMinute = 10) {}

  take(key: string): boolean {
    const t = this.now();
    const recent = (this.calls.get(key) ?? []).filter((at) => t - at < 60_000);
    if (recent.length >= this.perMinute) {
      this.calls.set(key, recent);
      return false;
    }
    recent.push(t);
    this.calls.set(key, recent);
    return true;
  }
}

/** Minor-unit exponents that differ from 2. Channex sends amounts as decimal strings. */
const EXPONENT: Record<string, number> = { JPY: 0, KRW: 0, VND: 0, BHD: 3, KWD: 3, OMR: 3, JOD: 3, TND: 3 };

/** Converts a decimal string to integer minor units exactly, without floating point. Refuses anything else. */
export function decimalToMinor(value: string, currency: string): number {
  const exponent = EXPONENT[currency.toUpperCase()] ?? 2;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) throw new Error(`"${value}" is not a decimal amount`);
  const [, whole, fraction = ''] = match;
  if (fraction.length > exponent) throw new Error(`"${value}" has more decimals than ${currency} allows`);
  const minor = Number(`${whole}${fraction.padEnd(exponent, '0')}`);
  if (!Number.isSafeInteger(minor)) throw new Error(`"${value}" is too large`);
  return minor;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const whole = (v: unknown, min: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= min ? v : min);
const fullName = (p: { name?: unknown; surname?: unknown } | undefined): string | undefined => {
  const name = [str(p?.name), str(p?.surname)].filter(Boolean).join(' ');
  return name || undefined;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Reads one Channex booking revision (the feed's `data[]` item, or its `attributes`). */
export function channexRevision(item: unknown): InboundRevision {
  const a = obj(obj(item).attributes ?? item);
  const currency = str(a.currency);
  if (!str(a.id) || !str(a.booking_id) || !currency) throw new Error('A Channex revision is missing its id, booking_id or currency');
  const status = a.status === 'cancelled' || a.status === 'modified' ? a.status : 'new';
  const customer = obj(a.customer);
  const guestName = fullName(customer);
  const rooms: InboundRoom[] = list(a.rooms).map((entry, i) => {
    const r = obj(entry);
    const nightsMinor: Record<string, number> = {};
    for (const [date, amount] of Object.entries(obj(r.days))) nightsMinor[date] = decimalToMinor(String(amount), currency);
    const taxes = list(r.taxes).map(obj);
    const inclusiveTaxes = taxes.filter((tax) => tax.is_inclusive === true);
    if (inclusiveTaxes.length && inclusiveTaxes.length !== taxes.length) throw new Error('A Channex room mixes inclusive and exclusive taxes');
    const occupancy = obj(r.occupancy);
    return {
      key: str(r.booking_room_id) ?? String(i),
      externalRoomId: str(r.room_type_id) ?? 'unmapped',
      externalRateId: str(r.rate_plan_id) ?? 'unmapped',
      checkIn: str(r.checkin_date) ?? String(a.arrival_date),
      checkOut: str(r.checkout_date) ?? String(a.departure_date),
      adults: whole(occupancy.adults, 1),
      children: whole(occupancy.children, 0),
      guestName: fullName(obj(list(r.guests)[0])) ?? guestName ?? 'Guest',
      nightsMinor,
      ...(inclusiveTaxes.length ? { pricesIncludeTax: true } : {}),
    };
  });
  const email = str(customer.mail);
  const phone = str(customer.phone);
  return {
    revisionId: String(a.id),
    bookingId: String(a.booking_id),
    status,
    currency,
    otaName: str(a.ota_name) ?? null,
    otaReservationCode: str(a.ota_reservation_code) ?? null,
    guest: { name: guestName ?? 'Guest', ...(email ? { email } : {}), ...(phone ? { phone } : {}) },
    rooms,
  };
}

/** Channex reports values it refused in `meta.warnings` while accepting the rest of the call. */
function ariResult(reply: Reply, sent: number): PublishResult {
  if (!reply.ok) return { state: 'failed', error: reply.error };
  const data = reply.body.data;
  const warnings = ((reply.body.meta as { warnings?: unknown[] } | undefined)?.warnings ?? []).map((w) => (typeof w === 'string' ? w : JSON.stringify(w)));
  if (sent > 0 && Array.isArray(data) && data.length === 0) return { state: 'failed', error: `Channex refused every value: ${warnings.join('; ') || 'no reason given'}` };
  return warnings.length ? { state: 'accepted', warnings } : { state: 'accepted' };
}

/** A revision that cannot be read must not stop the ones behind it. It goes to a person instead. Card data is dropped. */
function readable(item: unknown): InboundRevision {
  try {
    return channexRevision(item);
  } catch (err) {
    const a = ((item as { attributes?: unknown })?.attributes ?? item ?? {}) as Record<string, unknown>;
    const { guarantee: _card, ...raw } = a;
    return {
      revisionId: String(a.id ?? (item as { id?: unknown })?.id ?? 'unknown'),
      bookingId: String(a.booking_id ?? 'unknown'),
      status: 'new',
      currency: String(a.currency ?? ''),
      otaName: typeof a.ota_name === 'string' ? a.ota_name : null,
      otaReservationCode: typeof a.ota_reservation_code === 'string' ? a.ota_reservation_code : null,
      guest: { name: 'Guest' },
      rooms: [],
      problem: (err as Error).message,
      raw,
    };
  }
}

const FEED_PAGE = 100;
const MAX_FEED_PAGES = 20;

/** One Channex property, which is one StayOps hotel connection. */
export class ChannexChannelAdapter implements ChannelAdapter {
  readonly provider = 'channex';
  readonly simulated = false;

  constructor(
    private readonly client: ChannexClient,
    private readonly propertyId: string,
    private readonly limiter: ChannexRateLimiter = new ChannexRateLimiter(),
  ) {}

  capabilities(): ChannelCapabilities {
    // Channex applies updates asynchronously and returns task IDs, so an accepted update is not yet known to be applied.
    return { rates: true, availability: true, stopSell: true, reservationRevisions: true, confirmsApplied: false, sharedResourceProducts: false };
  }

  /** One value per date: Channex does not document whether `date_to` is inclusive, so ranges are not used. */
  async publishRates(items: readonly RatePush[]): Promise<PublishResult> {
    if (!items.length) return { state: 'accepted' };
    if (!this.limiter.take(`${this.propertyId}:restrictions`)) return { state: 'failed', error: 'Waiting for the Channex limit of 10 rate updates a minute for this property.' };
    const values = items.map((i) => ({ property_id: this.propertyId, rate_plan_id: i.externalRateId, date: i.date, rate: i.amountMinor }));
    return ariResult(await this.client.send('POST', '/restrictions', { values }), values.length);
  }

  async publishAvailability(items: readonly AvailabilityPush[]): Promise<PublishResult> {
    if (!items.length) return { state: 'accepted' };
    if (!this.limiter.take(`${this.propertyId}:availability`)) return { state: 'failed', error: 'Waiting for the Channex limit of 10 availability updates a minute for this property.' };
    const values = items.map((i) => ({ property_id: this.propertyId, room_type_id: i.externalRoomId, date: i.date, availability: i.stopSell ? 0 : Math.max(0, i.available) }));
    return ariResult(await this.client.send('POST', '/availability', { values }), values.length);
  }

  async pullReservations(): Promise<InboundRevision[]> {
    const out: InboundRevision[] = [];
    for (let page = 1; page <= MAX_FEED_PAGES; page++) {
      const query = new URLSearchParams({ 'filter[property_id]': this.propertyId, 'order[inserted_at]': 'asc', 'pagination[page]': String(page), 'pagination[limit]': String(FEED_PAGE) });
      const reply = await this.client.send('GET', `/booking_revisions/feed?${query.toString()}`);
      if (!reply.ok) throw new Error(`Could not read the Channex booking feed: ${reply.error}`);
      const data = (reply.body.data ?? []) as unknown[];
      out.push(...data.map(readable));
      if (data.length < FEED_PAGE) break;
    }
    return out;
  }

  async acknowledge(revisionId: string): Promise<void> {
    const reply = await this.client.send('POST', `/booking_revisions/${encodeURIComponent(revisionId)}/ack`);
    if (!reply.ok) throw new Error(`Channex did not accept the acknowledgement of revision ${revisionId}: ${reply.error}`);
  }
}
