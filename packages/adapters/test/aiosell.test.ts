// Aiosell, an Indian channel manager, takes a property-management system's rates and availability and sends it the
// bookings its channels take (MakeMyTrip, Goibibo, Booking.com, Agoda, Airbnb and others). The shapes here follow
// Aiosell's public PMS API documentation (support.aiosell.com, API Documentation). The values are synthetic.
import { describe, expect, it } from 'vitest';
import { AiosellChannelAdapter, AiosellClient, aiosellRevision } from '../src/aiosell';

const BASE = 'https://live.aiosell.com/api/v2/cm';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function stand(reply: (call: Call) => { status: number; body: unknown } | Error = () => ({ status: 200, body: { success: true, message: 'Updated Successfully' } })) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const call: Call = { url, method: String(init.method), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    calls.push(call);
    const r = reply(call);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { calls, client: new AiosellClient({ baseUrl: BASE, partnerId: 'stayops', fetch }) };
}

describe('sending availability to Aiosell', () => {
  it('posts one update per date for the hotel, rooms by code, and a stopped date as zero', async () => {
    const { calls, client } = stand();
    const adapter = new AiosellChannelAdapter(client, 'CITYCROWN');
    const result = await adapter.publishAvailability([
      { externalRoomId: 'CLAC', date: '2026-11-20', available: 6, stopSell: false },
      { externalRoomId: 'DXAC', date: '2026-11-20', available: 4, stopSell: true },
      { externalRoomId: 'CLAC', date: '2026-11-21', available: -1, stopSell: false },
    ]);
    expect(result).toEqual({ state: 'accepted' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/update/stayops`, method: 'POST' });
    expect(calls[0]!.headers['Content-Type']).toBe('application/json');
    expect(calls[0]!.body).toEqual({
      hotelCode: 'CITYCROWN',
      updates: [
        { startDate: '2026-11-20', endDate: '2026-11-20', rooms: [{ roomCode: 'CLAC', available: 6 }, { roomCode: 'DXAC', available: 0 }] },
        { startDate: '2026-11-21', endDate: '2026-11-21', rooms: [{ roomCode: 'CLAC', available: 0 }] },
      ],
    });
  });

  it('splits a long range into several calls, and reports a failure if any of them fails', async () => {
    let n = 0;
    const { calls, client } = stand(() => (++n === 2 ? { status: 200, body: { success: false, message: 'Invalid room code' } } : { status: 200, body: { success: true } }));
    const items = Array.from({ length: 40 }, (_, i) => ({ externalRoomId: 'CLAC', date: new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10), available: 3, stopSell: false }));
    const result = await new AiosellChannelAdapter(client, 'CITYCROWN').publishAvailability(items);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.reduce((s, c) => s + (c.body.updates as unknown[]).length, 0)).toBe(40);
    expect(result).toEqual({ state: 'failed', error: 'Aiosell refused the update: Invalid room code' });
  });

  it('sends nothing when there is nothing to send', async () => {
    const { calls, client } = stand();
    expect(await new AiosellChannelAdapter(client, 'CITYCROWN').publishAvailability([])).toEqual({ state: 'accepted' });
    expect(calls).toHaveLength(0);
  });
});

describe('sending rates to Aiosell', () => {
  it('posts each rate in rupees with its room and rate plan codes', async () => {
    const { calls, client } = stand();
    const result = await new AiosellChannelAdapter(client, 'CITYCROWN').publishRates([
      { externalRoomId: 'CLAC', externalRateId: 'CLAC-BAR', date: '2026-11-20', amountMinor: 200_000 },
      { externalRoomId: 'CLNA', externalRateId: 'CLNA-BAR', date: '2026-11-20', amountMinor: 174_950 },
    ]);
    expect(result).toEqual({ state: 'accepted' });
    expect(calls[0]).toMatchObject({ url: `${BASE}/update-rates/stayops`, method: 'POST' });
    expect(calls[0]!.body).toEqual({
      hotelCode: 'CITYCROWN',
      updates: [{ startDate: '2026-11-20', endDate: '2026-11-20', rates: [{ roomCode: 'CLAC', rateplanCode: 'CLAC-BAR', rate: 2000 }, { roomCode: 'CLNA', rateplanCode: 'CLNA-BAR', rate: 1749.5 }] }],
    });
  });
});

describe('when Aiosell cannot be reached or refuses', () => {
  it('names refused credentials, a rate limit, a server error and no answer, without echoing a credential', async () => {
    const outcome = async (reply: { status: number; body: unknown } | Error) => {
      const { client } = stand(() => reply);
      return new AiosellChannelAdapter(client, 'CITYCROWN').publishAvailability([{ externalRoomId: 'CLAC', date: '2026-11-20', available: 1, stopSell: false }]);
    };
    expect(await outcome({ status: 401, body: {} })).toEqual({ state: 'failed', error: 'Aiosell refused the credentials (401). Check the Aiosell settings.' });
    expect(await outcome({ status: 429, body: {} })).toEqual({ state: 'failed', error: 'Aiosell rate limit reached (429). It will be retried.' });
    expect(await outcome({ status: 503, body: { message: 'Maintenance' } })).toEqual({ state: 'failed', error: 'Aiosell answered 503: Maintenance' });
    expect(await outcome(new Error('socket hang up'))).toEqual({ state: 'failed', error: 'Aiosell gave no answer (network error or timeout). It will be retried.' });
  });

  it('signs every call with HTTP Basic Auth, as Aiosell requires', async () => {
    const calls: Array<Record<string, string>> = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      calls.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const client = new AiosellClient({ baseUrl: BASE, partnerId: 'stayops', credentials: { username: 'stayops', password: 'test-only' }, fetch });
    await new AiosellChannelAdapter(client, 'CITYCROWN').publishRates([{ externalRoomId: 'CLAC', externalRateId: 'CLAC-BAR', date: '2026-11-20', amountMinor: 100 }]);
    expect(calls[0]).toMatchObject({ Authorization: `Basic ${Buffer.from('stayops:test-only').toString('base64')}`, 'Content-Type': 'application/json' });
  });
});

describe('when Aiosell accepts a call but ignores part of it', () => {
  // Aiosell's sandbox answers {"success": true} with a warning, and stores nothing, for a code it does not know,
  // including a known code in the wrong case. Counting that as accepted would fail silently.
  it('reports the update as failed, naming what Aiosell ignored', async () => {
    const { client } = stand(() => ({ status: 200, body: { success: true, warnings: ['INVALID_ROOM_CODE : DXAC', 'INVALID_RATEPLAN_CODE : DXAC-BAR'], message: 'Request Received Successfully' } }));
    const result = await new AiosellChannelAdapter(client, 'CITYCROWN').publishRates([{ externalRoomId: 'DXAC', externalRateId: 'DXAC-BAR', date: '2026-11-20', amountMinor: 100 }]);
    expect(result).toEqual({ state: 'failed', error: 'Aiosell ignored part of the update: INVALID_ROOM_CODE : DXAC; INVALID_RATEPLAN_CODE : DXAC-BAR' });
  });

  it('accepts a reply whose warnings list is empty', async () => {
    const { client } = stand(() => ({ status: 200, body: { success: true, warnings: [], message: 'Inventory Updated Successfully' } }));
    expect(await new AiosellChannelAdapter(client, 'CITYCROWN').publishAvailability([{ externalRoomId: 'dxac', date: '2026-11-20', available: 1, stopSell: false }])).toEqual({ state: 'accepted' });
  });
});

describe("reading a hotel's codes from Aiosell", () => {
  const details = {
    hotel_id: 'CITYCROWN',
    rooms: [
      { room_id: 'dxac', room_name: 'Deluxe AC', active: true, rateplans: [{ rateplan_id: 'dxac-s-ep', occupancy: 1 }, { rateplan_id: 'dxac-d-ep', occupancy: 2 }] },
      { room_id: 'clac', room_name: 'Classic AC', active: true, rateplans: [{ rateplan_id: 'clac-d-ep', occupancy: 2 }] },
    ],
  };

  it('asks for the property details with the partner ID, and returns each room with its rate plan codes', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify(details), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const client = new AiosellClient({ baseUrl: BASE, partnerId: 'stayops', credentials: { username: 'u', password: 'p' }, fetch });
    expect(await client.propertyDetails('CITYCROWN')).toEqual({
      ok: true,
      rooms: [
        { roomCode: 'dxac', name: 'Deluxe AC', rateplanCodes: ['dxac-s-ep', 'dxac-d-ep'] },
        { roomCode: 'clac', name: 'Classic AC', rateplanCodes: ['clac-d-ep'] },
      ],
    });
    expect(calls[0]).toMatchObject({ url: `${BASE}/property_details/CITYCROWN?partnerId=stayops`, method: 'GET' });
    expect(calls[0]!.headers.Authorization).toMatch(/^Basic /);
  });

  it('reports a refusal or an answer without rooms', async () => {
    const answering = (status: number, body: unknown) =>
      new AiosellClient({ baseUrl: BASE, partnerId: 'stayops', fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof globalThis.fetch });
    expect(await answering(400, { message: 'Invalid credentials' }).propertyDetails('CITYCROWN')).toEqual({ ok: false, error: 'Aiosell answered 400: Invalid credentials' });
    expect(await answering(200, { hotel_id: 'CITYCROWN' }).propertyDetails('CITYCROWN')).toEqual({ ok: false, error: 'Aiosell listed no rooms for hotel CITYCROWN' });
    // Aiosell's sandbox answers a wrong login with 400, not 401.
    expect(await answering(400, { message: 'Authentication Required!' }).propertyDetails('CITYCROWN')).toEqual({ ok: false, error: 'Aiosell refused the credentials (400). Check the Aiosell settings.' });
  });
});

const booking = (overrides: Record<string, unknown> = {}) => ({
  action: 'book',
  hotelCode: 'CITYCROWN',
  channel: 'MakeMyTrip',
  bookingId: 'NH7300000001',
  cmBookingId: 'AIO-1',
  bookedOn: '2026-11-13 10:15:00',
  checkin: '2026-11-20',
  checkout: '2026-11-22',
  segment: 'OTA',
  specialRequests: '',
  pah: false,
  amount: { amountAfterTax: 4000, amountBeforeTax: 4000, tax: 0, currency: 'INR' },
  guest: { firstName: 'Asha', lastName: 'Rao', email: 'asha.rao@example.com', phone: '+910000000000', address: { line1: '', city: 'Pune', state: '', country: 'India', zipCode: '' } },
  rooms: [{ roomCode: 'CLAC', rateplanCode: 'CLAC-BAR', guestName: 'Asha Rao', occupancy: { adults: 2, children: 1 }, prices: [{ date: '2026-11-20', sellRate: 2000 }, { date: '2026-11-21', sellRate: 2000 }] }],
  ...overrides,
});

describe('reading a booking Aiosell sends', () => {
  it('reads a new booking: stay, guest, channel, and each night in paise', () => {
    const raw = JSON.stringify(booking());
    const r = aiosellRevision(raw);
    expect(r).toMatchObject({
      bookingId: 'MakeMyTrip:NH7300000001',
      status: 'new',
      currency: 'INR',
      otaName: 'MakeMyTrip',
      otaReservationCode: 'NH7300000001',
      guest: { name: 'Asha Rao', email: 'asha.rao@example.com', phone: '+910000000000' },
      rooms: [{ key: '0', externalRoomId: 'CLAC', externalRateId: 'CLAC-BAR', checkIn: '2026-11-20', checkOut: '2026-11-22', adults: 2, children: 1, guestName: 'Asha Rao', nightsMinor: { '2026-11-20': 200_000, '2026-11-21': 200_000 } }],
    });
    expect(r.rooms[0]).not.toHaveProperty('pricesIncludeTax');
    expect(r.problem).toBeUndefined();
  });

  it('drops a name part Aiosell sends as the word null, so no guest is called "Rao null"', () => {
    const r = aiosellRevision(JSON.stringify(booking({ guest: { firstName: 'Asha', lastName: 'null' }, rooms: [{ roomCode: 'CLAC', rateplanCode: 'CLAC-BAR', guestName: 'Asha Rao null', occupancy: { adults: 2 }, prices: [{ date: '2026-11-20', sellRate: 2000 }] }] })));
    expect(r.guest.name).toBe('Asha');
    expect(r.rooms[0]?.guestName).toBe('Asha Rao');
  });

  it('falls back to Guest when every name part is missing or the word null', () => {
    const r = aiosellRevision(JSON.stringify(booking({ guest: { firstName: null, lastName: 'undefined' }, rooms: [{ roomCode: 'CLAC', rateplanCode: 'CLAC-BAR', guestName: 'null', occupancy: { adults: 2 }, prices: [{ date: '2026-11-20', sellRate: 2000 }] }] })));
    expect(r.guest.name).toBe('Guest');
    expect(r.rooms[0]?.guestName).toBe('Guest');
  });

  it('gives the same delivery the same revision, and a changed one a new revision', () => {
    const raw = JSON.stringify(booking());
    expect(aiosellRevision(raw).revisionId).toBe(aiosellRevision(raw).revisionId);
    expect(aiosellRevision(JSON.stringify(booking({ action: 'modify', checkout: '2026-11-23' }))).revisionId).not.toBe(aiosellRevision(raw).revisionId);
  });

  it('reads a modification and a cancellation of the same booking', () => {
    expect(aiosellRevision(JSON.stringify(booking({ action: 'modify' })))).toMatchObject({ bookingId: 'MakeMyTrip:NH7300000001', status: 'modified' });
    const cancel = aiosellRevision(JSON.stringify({ action: 'cancel', hotelCode: 'CITYCROWN', channel: 'MakeMyTrip', bookingId: 'NH7300000001' }));
    expect(cancel).toMatchObject({ bookingId: 'MakeMyTrip:NH7300000001', status: 'cancelled', rooms: [] });
    expect(cancel.problem).toBeUndefined();
  });

  it('marks nightly prices as tax-inclusive only when they add up to the total after tax', () => {
    const withTax = { amountAfterTax: 4200, amountBeforeTax: 4000, tax: 200, currency: 'INR' };
    const inclusive = aiosellRevision(JSON.stringify(booking({ amount: withTax, rooms: [{ ...booking().rooms[0], prices: [{ date: '2026-11-20', sellRate: 2100 }, { date: '2026-11-21', sellRate: 2100 }] }] })));
    expect(inclusive.rooms[0]?.pricesIncludeTax).toBe(true);
    const exclusive = aiosellRevision(JSON.stringify(booking({ amount: withTax })));
    expect(exclusive.rooms[0]).not.toHaveProperty('pricesIncludeTax');
    expect(exclusive.problem).toBeUndefined();
  });

  it('hands a booking to a person when its prices match neither total, or it cannot be read', () => {
    const odd = aiosellRevision(JSON.stringify(booking({ amount: { amountAfterTax: 4500, amountBeforeTax: 4300, tax: 200, currency: 'INR' } })));
    expect(odd.problem).toMatch(/add up/);
    expect(odd.rooms).toEqual([]);
    expect(odd.otaReservationCode).toBe('NH7300000001');
    expect(aiosellRevision(JSON.stringify(booking({ bookingId: '' }))).problem).toMatch(/bookingId/);
    expect(aiosellRevision(JSON.stringify(booking({ rooms: [{ ...booking().rooms[0], prices: [{ date: '2026-11-20', sellRate: 'two thousand' }] }] }))).problem).toBeDefined();
    expect(aiosellRevision('not json').problem).toMatch(/JSON/);
  });

  it('never keeps the card details Aiosell may send, whether or not the booking can be read', () => {
    const creditCard = { cardNumber: 'ENCRYPTED-CARD-NUMBER', cvv: 'ENCRYPTED-CVV', expiry: 'ENCRYPTED-EXPIRY', cardHolderName: 'ENCRYPTED-NAME', cardType: 'ENCRYPTED-TYPE' };
    const odd = aiosellRevision(JSON.stringify(booking({ creditCard, amount: { amountAfterTax: 4500, amountBeforeTax: 4300, tax: 200, currency: 'INR' } })));
    expect(odd.problem).toBeDefined();
    const readable = aiosellRevision(JSON.stringify(booking({ creditCard })));
    expect(readable.problem).toBeUndefined();
    for (const r of [odd, readable]) {
      expect(JSON.stringify(r)).not.toContain('ENCRYPTED');
      expect(JSON.stringify(r)).not.toContain('creditCard');
    }
  });

  it('keeps the guest address out of what it stores for a person to check', () => {
    const odd = aiosellRevision(JSON.stringify(booking({ amount: { amountAfterTax: 4500, amountBeforeTax: 4300, tax: 200, currency: 'INR' } })));
    expect(odd.problem).toBeDefined();
    expect(JSON.stringify(odd.raw)).toContain('NH7300000001');
    expect(JSON.stringify(odd.raw)).not.toContain('Pune');
    expect(JSON.stringify(odd.raw)).not.toContain('asha.rao@example.com');
  });
});
