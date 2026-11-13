// Connecting a hotel to Aiosell. Aiosell assigns the hotel code; StayOps names each room type by its own code and each
// rate plan as <room code>-<plan code>, which Aiosell's team maps to the channels. Only public plans go out, and a
// year of rates and availability is queued for the first send.
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, testAdmin } from '../../../test-support/fixtures';
import { connectAiosell } from '../src/aiosell-connect';

afterAll(closeTestDb);

const rows = async <T>(sql: string, params: unknown[]) => (await testAdmin().query(sql, params)).rows as T[];

describe('connecting a hotel to Aiosell', () => {
  it('records the hotel code, maps every room type to each public plan by code, and queues a year to send', async () => {
    const h = await makeHotel();
    const result = await connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-1' });

    const [connection] = await rows<{ provider: string; external_ref: string; state: string; simulated: boolean }>(`SELECT provider, external_ref, state, simulated FROM channel_connections WHERE id = $1`, [result.connectionId]);
    expect(connection).toEqual({ provider: 'aiosell', external_ref: 'HOTEL-1', state: 'live', simulated: false });

    const mappings = await rows<{ room: string; rate: string; type_code: string; plan_code: string }>(
      `SELECT m.external_room_id AS room, m.external_rate_id AS rate, t.code AS type_code, p.code AS plan_code
         FROM channel_mappings m JOIN room_types t ON t.id = m.room_type_id JOIN rate_plans p ON p.id = m.rate_plan_id
        WHERE m.connection_id = $1 ORDER BY room`,
      [result.connectionId],
    );
    expect(mappings.length).toBe(result.mappings);
    expect(mappings.length).toBeGreaterThan(0);
    for (const m of mappings) expect(m).toMatchObject({ room: m.type_code, rate: `${m.type_code}-${m.plan_code}` });

    const queued = await rows<{ kind: string }>(`SELECT kind FROM channel_publications WHERE connection_id = $1 ORDER BY kind`, [result.connectionId]);
    expect(queued.map((q) => q.kind)).toEqual(['availability', 'rates']);
    expect(result.codes).toEqual(expect.arrayContaining(mappings.map((m) => ({ roomCode: m.room, rateplanCode: m.rate }))));
  });

  it('refuses to connect the same hotel twice, and refuses an empty hotel code', async () => {
    const h = await makeHotel();
    await connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-2' });
    await expect(connectAiosell(h.ctx, { propertyId: h.propertyId, hotelCode: 'HOTEL-2' })).rejects.toThrow(/already connected/);
    const other = await makeHotel();
    await expect(connectAiosell(other.ctx, { propertyId: other.propertyId, hotelCode: '  ' })).rejects.toThrow(/hotel code/);
  });
});
