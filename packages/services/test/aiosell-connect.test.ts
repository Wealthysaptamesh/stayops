// Connecting a hotel to Aiosell. Aiosell assigns the hotel code and lists the hotel's room and rate plan codes; StayOps
// maps each room type and its public plan to those exact codes (they are case-sensitive), one Aiosell plan per
// occupancy. Corporate plans never go out, and a year of rates and availability is queued for the first send.
import { AiosellChannelAdapter, AiosellClient } from '@stayops/adapters';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, testAdmin } from '../../../test-support/fixtures';
import { connectAiosell } from '../src/aiosell-connect';
import { dispatchPublications } from '../src/distribution';

afterAll(closeTestDb);

const rows = async <T>(sql: string, params: unknown[]) => (await testAdmin().query(sql, params)).rows as T[];

/** A stand-in for Aiosell: lists the hotel's rooms, and records every rate and availability update it receives. */
function fakeAiosell(rooms: unknown[] = [{ room_id: 'std', room_name: 'STD', rateplans: [{ rateplan_id: 'std-s-ep' }, { rateplan_id: 'std-d-ep' }, { rateplan_id: 'std-d-cp' }] }]) {
  const updates: Array<{ path: string; body: { updates: Array<Record<string, unknown>> } }> = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace('/api/v2/cm', '');
    if (path.startsWith('/property_details/')) return new Response(JSON.stringify({ hotel_id: 'HOTEL-1', rooms }), { status: 200 });
    updates.push({ path, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ success: true, message: 'Updated Successfully' }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { updates, client: new AiosellClient({ baseUrl: 'https://live.aiosell.com/api/v2/cm', partnerId: 'stayops', credentials: { username: 'u', password: 'p' }, fetch }) };
}

describe('connecting a hotel to Aiosell', () => {
  it("maps each room type to Aiosell's own codes, one per occupancy, and queues a year to send", async () => {
    const h = await makeHotel();
    const aiosell = fakeAiosell();
    const result = await connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-1', client: aiosell.client });

    const [connection] = await rows<{ provider: string; external_ref: string; state: string; simulated: boolean }>(`SELECT provider, external_ref, state, simulated FROM channel_connections WHERE id = $1`, [result.connectionId]);
    expect(connection).toEqual({ provider: 'aiosell', external_ref: 'HOTEL-1', state: 'live', simulated: false });

    const mappings = await rows<{ room: string; rate: string; plan_code: string }>(
      `SELECT m.external_room_id AS room, m.external_rate_id AS rate, p.code AS plan_code
         FROM channel_mappings m JOIN rate_plans p ON p.id = m.rate_plan_id
        WHERE m.connection_id = $1 ORDER BY rate`,
      [result.connectionId],
    );
    expect(mappings).toEqual([
      { room: 'std', rate: 'std-d-ep', plan_code: 'BAR' },
      { room: 'std', rate: 'std-s-ep', plan_code: 'BAR' },
    ]);
    expect(result.mappings).toBe(2);

    const queued = await rows<{ kind: string }>(`SELECT kind FROM channel_publications WHERE connection_id = $1 ORDER BY kind`, [result.connectionId]);
    expect(queued.map((q) => q.kind)).toEqual(['availability', 'rates']);
  });

  it('sends the same nightly rate to each occupancy plan, and availability once per room type', async () => {
    const h = await makeHotel({ rateDays: 3 });
    const aiosell = fakeAiosell();
    await connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-1', client: aiosell.client });
    await dispatchPublications(h.ctx, h.propertyId, () => new AiosellChannelAdapter(aiosell.client, 'HOTEL-1'));

    const rates = aiosell.updates.filter((u) => u.path === '/update-rates/stayops').flatMap((u) => u.body.updates);
    const first = rates[0] as { rates: Array<{ roomCode: string; rateplanCode: string; rate: number }> };
    expect(first.rates).toEqual(expect.arrayContaining([
      { roomCode: 'std', rateplanCode: 'std-s-ep', rate: 3000 },
      { roomCode: 'std', rateplanCode: 'std-d-ep', rate: 3000 },
    ]));
    expect(first.rates.some((r) => r.rateplanCode === 'std-d-cp')).toBe(false);
    const availability = aiosell.updates.filter((u) => u.path === '/update/stayops').flatMap((u) => u.body.updates) as Array<{ rooms: unknown[] }>;
    expect(availability[0]!.rooms).toEqual([{ roomCode: 'std', available: 2 }]);
  });

  it('records nothing when Aiosell has no match for a room type, or cannot be read', async () => {
    const h = await makeHotel({ rooms: { STD: 1, SUITE: 1 } });
    await expect(connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-1', client: fakeAiosell().client })).rejects.toThrow(/room type SUITE/);
    const failing = new AiosellClient({ baseUrl: 'https://live.aiosell.com/api/v2/cm', partnerId: 'stayops', fetch: (async () => new Response('{}', { status: 400 })) as unknown as typeof globalThis.fetch });
    await expect(connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-1', client: failing })).rejects.toThrow(/Aiosell answered 400/);
    expect(await rows(`SELECT id FROM channel_connections WHERE property_id = $1`, [h.propertyId])).toEqual([]);
  });

  it('refuses to connect the same hotel twice, and refuses an empty hotel code', async () => {
    const h = await makeHotel();
    await connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-2', client: fakeAiosell().client });
    await expect(connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-2', client: fakeAiosell().client })).rejects.toThrow(/already connected/);
    const other = await makeHotel();
    await expect(connectAiosell(other.ctx, { propertyId: other.propertyId, hotelCode: '  ', client: fakeAiosell().client })).rejects.toThrow(/hotel code/);
  });
});
