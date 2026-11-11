// The Channex connector, against a stand-in for its HTTP API. What is pinned here is what Channex documents
// (docs.channex.io): the user-api-key header, the `values` arrays, integer minor units for rates, 10 ARI calls a
// minute per property, the booking revision feed and its acknowledgement. Passing these is not Channex certification.
import { describe, expect, it } from 'vitest';
import { ChannexChannelAdapter, ChannexClient, ChannexRateLimiter, channexRevision, decimalToMinor } from '../src/channex';

const PROPERTY = '11111111-1111-4111-8111-111111111111';

interface Sent { method: string; url: string; headers: Record<string, string>; body: unknown }

function fakeChannex(reply: (sent: Sent) => { status: number; body?: unknown; headers?: Record<string, string> } | Error) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const s: Sent = { method: init.method ?? 'GET', url, headers: { ...(init.headers as Record<string, string>) }, body: init.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(s);
    const r = reply(s);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json', ...r.headers } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const accepted = { status: 200, body: { data: [{ id: 'task-1', type: 'task' }], meta: { message: 'Success' } } };

function adapter(reply: Parameters<typeof fakeChannex>[0], now = () => 0) {
  const api = fakeChannex(reply);
  const client = new ChannexClient({ baseUrl: 'https://staging.channex.io/api/v1/', apiKey: 'test-key', fetch: api.fetch });
  return { api, adapter: new ChannexChannelAdapter(client, PROPERTY, new ChannexRateLimiter(now)) };
}

describe('sending prices and availability to Channex', () => {
  it('sends one value per date with the rate in minor units, under the user-api-key header', async () => {
    const { api, adapter: a } = adapter(() => accepted);
    const result = await a.publishRates([
      { externalRoomId: 'room-a', externalRateId: 'rate-a', date: '2027-11-22', amountMinor: 33300 },
      { externalRoomId: 'room-a', externalRateId: 'rate-a', date: '2027-11-23', amountMinor: 35000 },
    ]);
    expect(result).toEqual({ state: 'accepted' });
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]).toMatchObject({ method: 'POST', url: 'https://staging.channex.io/api/v1/restrictions' });
    expect(api.sent[0]?.headers['user-api-key']).toBe('test-key');
    expect(api.sent[0]?.body).toEqual({
      values: [
        { property_id: PROPERTY, rate_plan_id: 'rate-a', date: '2027-11-22', rate: 33300 },
        { property_id: PROPERTY, rate_plan_id: 'rate-a', date: '2027-11-23', rate: 35000 },
      ],
    });
  });

  it('sends availability per room type and date, and a stopped date as zero', async () => {
    const { api, adapter: a } = adapter(() => accepted);
    await a.publishAvailability([
      { externalRoomId: 'room-a', date: '2027-11-22', available: 4, stopSell: false },
      { externalRoomId: 'room-a', date: '2027-11-23', available: 4, stopSell: true },
    ]);
    expect(api.sent[0]?.url).toBe('https://staging.channex.io/api/v1/availability');
    expect(api.sent[0]?.body).toEqual({
      values: [
        { property_id: PROPERTY, room_type_id: 'room-a', date: '2027-11-22', availability: 4 },
        { property_id: PROPERTY, room_type_id: 'room-a', date: '2027-11-23', availability: 0 },
      ],
    });
  });

  it('sends nothing for an empty update', async () => {
    const { api, adapter: a } = adapter(() => accepted);
    expect(await a.publishRates([])).toEqual({ state: 'accepted' });
    expect(api.sent).toHaveLength(0);
  });

  it('reports values Channex rejected while accepting the rest', async () => {
    const { adapter: a } = adapter(() => ({ status: 200, body: { data: [{ id: 'task-1', type: 'task' }], meta: { message: 'Success', warnings: [{ date: '2020-01-01', warning: 'Date in the past' }] } } }));
    const result = await a.publishRates([{ externalRoomId: 'room-a', externalRateId: 'rate-a', date: '2027-11-22', amountMinor: 1000 }]);
    expect(result.state).toBe('accepted');
    expect(result.state === 'accepted' && result.warnings?.[0]).toMatch(/Date in the past/);
  });

  it('fails when Channex rejects every value', async () => {
    const { adapter: a } = adapter(() => ({ status: 200, body: { data: [], meta: { message: 'Success', warnings: [{ warning: 'rate must be greater than 0' }] } } }));
    const result = await a.publishRates([{ externalRoomId: 'room-a', externalRateId: 'rate-a', date: '2027-11-22', amountMinor: 1000 }]);
    expect(result).toMatchObject({ state: 'failed' });
    expect(result.state === 'failed' && result.error).toMatch(/greater than 0/);
  });

  it('fails, to be retried later, on a rate limit, a server error, a timeout and a validation error', async () => {
    const cases: Array<[Parameters<typeof fakeChannex>[0], RegExp]> = [
      [() => ({ status: 429, headers: { 'retry-after': '12' }, body: { errors: { code: 'http_too_many_requests', title: 'Too Many Requests' } } }), /rate limit.*12/i],
      [() => ({ status: 503, body: {} }), /503/],
      [() => new Error('The operation was aborted due to timeout'), /no answer/i],
      [() => ({ status: 422, body: { errors: { code: 'validation_error', title: 'Validation Error', details: { rate: ['must be greater than 0'] } } } }), /Validation Error.*greater than 0/],
      [() => ({ status: 401, body: { errors: { code: 'unauthorized', title: 'Unauthorized' } } }), /api key/i],
    ];
    for (const [reply, message] of cases) {
      const result = await adapter(reply).adapter.publishAvailability([{ externalRoomId: 'room-a', date: '2027-11-22', available: 1, stopSell: false }]);
      expect(result.state, String(message)).toBe('failed');
      expect(result.state === 'failed' && result.error).toMatch(message);
    }
  });

  it('keeps to 10 calls a minute per property for each kind of update, without calling Channex beyond it', async () => {
    let t = 0;
    const { api, adapter: a } = adapter(() => accepted, () => t);
    const one = [{ externalRoomId: 'room-a', date: '2027-11-22', available: 1, stopSell: false }];
    for (let i = 0; i < 10; i++) expect((await a.publishAvailability(one)).state).toBe('accepted');
    const eleventh = await a.publishAvailability(one);
    expect(eleventh).toMatchObject({ state: 'failed' });
    expect(eleventh.state === 'failed' && eleventh.error).toMatch(/limit/i);
    expect(api.sent).toHaveLength(10);
    // Rates have their own allowance.
    expect((await a.publishRates([{ externalRoomId: 'room-a', externalRateId: 'rate-a', date: '2027-11-22', amountMinor: 100 }])).state).toBe('accepted');
    t = 60_001;
    expect((await a.publishAvailability(one)).state).toBe('accepted');
  });

  it('says what it can do: rates, availability and bookings, but not confirmation that a change is applied', () => {
    expect(adapter(() => accepted).adapter.capabilities()).toEqual({ rates: true, availability: true, stopSell: true, reservationRevisions: true, confirmsApplied: false, sharedResourceProducts: false });
  });
});

const revision = {
  id: 'rev-1',
  type: 'booking_revision',
  attributes: {
    id: 'rev-1',
    booking_id: 'book-1',
    property_id: PROPERTY,
    status: 'new',
    currency: 'INR',
    ota_name: 'Booking.com',
    ota_reservation_code: '4711',
    arrival_date: '2027-11-22',
    departure_date: '2027-11-24',
    amount: '153.00',
    customer: { name: 'Asha', surname: 'Rao', mail: 'asha@example.com', phone: '+91 90000 00001' },
    rooms: [
      { booking_room_id: 'br-1', room_type_id: 'room-a', rate_plan_id: 'rate-a', checkin_date: '2027-11-22', checkout_date: '2027-11-24', amount: '153.00', days: { '2027-11-22': '76.50', '2027-11-23': '76.50' }, occupancy: { adults: 2, children: 1, infants: 0 }, guests: [{ name: 'Asha', surname: 'Rao' }] },
    ],
  },
};

describe('reading bookings from Channex', () => {
  it('marks a room with an inclusive Channex tax as already tax-inclusive', () => {
    const withTax = { ...revision, attributes: { ...revision.attributes, rooms: [{ ...revision.attributes.rooms[0], taxes: [{ name: 'GST', is_inclusive: true, total_price: '16.39' }] }] } };
    expect(channexRevision(withTax).rooms[0]).toMatchObject({ pricesIncludeTax: true });
  });

  it('turns a revision into rooms with an exact price per night in minor units', () => {
    expect(channexRevision(revision)).toEqual({
      revisionId: 'rev-1',
      bookingId: 'book-1',
      status: 'new',
      currency: 'INR',
      otaName: 'Booking.com',
      otaReservationCode: '4711',
      guest: { name: 'Asha Rao', email: 'asha@example.com', phone: '+91 90000 00001' },
      rooms: [{ key: 'br-1', externalRoomId: 'room-a', externalRateId: 'rate-a', checkIn: '2027-11-22', checkOut: '2027-11-24', adults: 2, children: 1, guestName: 'Asha Rao', nightsMinor: { '2027-11-22': 7650, '2027-11-23': 7650 } }],
    });
  });

  it('marks a room Channex could not map, and names a guest with no name', () => {
    const r = channexRevision({ ...revision, attributes: { ...revision.attributes, customer: {}, rooms: [{ ...revision.attributes.rooms[0], booking_room_id: undefined, room_type_id: null, rate_plan_id: null, guests: [] }] } });
    expect(r.rooms[0]).toMatchObject({ key: '0', externalRoomId: 'unmapped', externalRateId: 'unmapped', guestName: 'Guest' });
    expect(r.guest).toEqual({ name: 'Guest' });
  });

  it('reads the feed oldest first, every page, then acknowledges one revision', async () => {
    const { api, adapter: a } = adapter((s) => {
      if (s.url.includes('/ack')) return { status: 200, body: { meta: { message: 'Success' } } };
      const page = Number(new URL(s.url).searchParams.get('pagination[page]'));
      return { status: 200, body: { data: page === 1 ? [revision] : [], meta: { total: 1, page, limit: 100 } } };
    });
    const pending = await a.pullReservations();
    expect(pending.map((p) => p.revisionId)).toEqual(['rev-1']);
    const feed = new URL(api.sent[0]?.url as string);
    expect(feed.pathname).toBe('/api/v1/booking_revisions/feed');
    expect(feed.searchParams.get('filter[property_id]')).toBe(PROPERTY);
    expect(feed.searchParams.get('order[inserted_at]')).toBe('asc');
    expect(feed.searchParams.get('pagination[limit]')).toBe('100');
    await a.acknowledge('rev-1');
    expect(api.sent.at(-1)).toMatchObject({ method: 'POST', url: 'https://staging.channex.io/api/v1/booking_revisions/rev-1/ack' });
  });

  it('fails loudly when the feed cannot be read or an acknowledgement is refused', async () => {
    await expect(adapter(() => ({ status: 500, body: {} })).adapter.pullReservations()).rejects.toThrow(/500/);
    await expect(adapter(() => ({ status: 404, body: { errors: { code: 'resource_not_found', title: 'Resource Not Found' } } })).adapter.acknowledge('rev-x')).rejects.toThrow(/Resource Not Found/);
  });
});

describe('decimal prices to minor units', () => {
  it('converts exactly, without floating point', () => {
    expect(decimalToMinor('76.50', 'INR')).toBe(7650);
    expect(decimalToMinor('76.5', 'INR')).toBe(7650);
    expect(decimalToMinor('100', 'INR')).toBe(10000);
    expect(decimalToMinor('0.29', 'USD')).toBe(29);
    expect(decimalToMinor('1999.99', 'INR')).toBe(199999);
    expect(decimalToMinor('500', 'JPY')).toBe(500);
  });

  it('refuses anything that is not a plain decimal amount, or has more decimals than the currency', () => {
    for (const bad of ['', 'abc', '1,000.00', '-5.00', '76.505', '1e3']) expect(() => decimalToMinor(bad, 'INR'), bad).toThrow();
  });
});
