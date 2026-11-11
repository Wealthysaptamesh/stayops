// Connecting a hotel to Channex: its property, room types and public rate plans are created in Channex through the
// API, each mapped to the StayOps room type and plan, and a full sync is queued. Against a stand-in for Channex's API.
import { ChannexClient } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { addDays } from '@stayops/domain';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel } from '../../../test-support/fixtures';
import { connectChannex } from '../src/channex-connect';
import { getConnectionHealth, listPublications } from '../src/distribution';

afterAll(closeTestDb);

function fakeChannex(failOn?: string) {
  const calls: Array<{ path: string; body: Record<string, Record<string, unknown>> }> = [];
  let n = 0;
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    const body = JSON.parse(String(init.body ?? '{}'));
    calls.push({ path, body });
    if (failOn && path === failOn) return new Response(JSON.stringify({ errors: { code: 'validation_error', title: 'Validation Error' } }), { status: 422 });
    return new Response(JSON.stringify({ data: { id: `chx-${path.slice(1)}-${++n}`, type: path.slice(1) } }), { status: 201 });
  }) as typeof globalThis.fetch;
  return { calls, client: new ChannexClient({ baseUrl: 'https://staging.channex.io/api/v1', apiKey: 'test-key', fetch }) };
}

describe('connecting a hotel to Channex', () => {
  it('creates the hotel, its room types and public rate plans in Channex, maps them, and queues a full sync', async () => {
    const h = await makeHotel();
    const channex = fakeChannex();
    const result = await connectChannex(h.ctx, { propertyId: h.propertyId, client: channex.client });

    const property = channex.calls.find((c) => c.path === '/properties');
    expect(property?.body.property).toMatchObject({ title: 'Test Hotel', currency: 'INR', timezone: 'Asia/Kolkata', property_type: 'hotel' });

    const roomTypes = channex.calls.filter((c) => c.path === '/room_types');
    expect(roomTypes).toHaveLength(Object.keys(h.roomTypes).length);
    const std = roomTypes.find((c) => c.body.room_type?.title === 'STD');
    expect(std?.body.room_type).toMatchObject({ property_id: result.channexPropertyId, count_of_rooms: h.roomTypes.STD!.roomIds.length, occ_children: 0, occ_infants: 0 });

    // Only the public plan goes to channels; the corporate plan stays off them.
    const plans = channex.calls.filter((c) => c.path === '/rate_plans');
    expect(plans).toHaveLength(Object.keys(h.roomTypes).length);
    expect(plans[0]?.body.rate_plan).toMatchObject({ property_id: result.channexPropertyId, sell_mode: 'per_room', options: [{ is_primary: true }] });

    const [health] = await getConnectionHealth(h.ctx, h.propertyId);
    expect(health).toMatchObject({ provider: 'channex', state: 'live' });
    const connection = await withTenant(h.ctx.db, h.ctx.tenantId, (tx) => tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, result.connectionId)));
    expect(connection[0]).toMatchObject({ externalRef: result.channexPropertyId, simulated: false });
    const mappings = await withTenant(h.ctx.db, h.ctx.tenantId, (tx) => tx.select().from(schema.channelMappings).where(eq(schema.channelMappings.connectionId, result.connectionId)));
    expect(mappings.map((m) => m.ratePlanId).every((id) => id === h.planId)).toBe(true);
    expect(mappings).toHaveLength(Object.keys(h.roomTypes).length);

    const queued = await listPublications(h.ctx, { propertyId: h.propertyId });
    expect(queued.map((p) => p.kind).sort()).toEqual(['availability', 'rates']);
  });

  it('refuses to connect the same hotel twice', async () => {
    const h = await makeHotel();
    await connectChannex(h.ctx, { propertyId: h.propertyId, client: fakeChannex().client });
    await expect(connectChannex(h.ctx, { propertyId: h.propertyId, client: fakeChannex().client })).rejects.toMatchObject({ code: 'already_connected' });
  });

  it('does not send past dates when the hotel business date is behind today', async () => {
    const h = await makeHotel({ businessDate: '2026-10-29' });
    const result = await connectChannex(h.ctx, { propertyId: h.propertyId, client: fakeChannex().client });
    const queued = (await listPublications(h.ctx, { propertyId: h.propertyId })).filter((p) => p.connectionId === result.connectionId);
    expect(queued).toHaveLength(2);
    for (const publication of queued) {
      expect(publication.payload).toEqual({ from: '2026-11-02', to: addDays('2026-11-02', 500) });
    }
  });

  it('records nothing in StayOps when Channex refuses part of the setup, and names what it already created there', async () => {
    const h = await makeHotel();
    const channex = fakeChannex('/rate_plans');
    await expect(connectChannex(h.ctx, { propertyId: h.propertyId, client: channex.client })).rejects.toThrow(/chx-properties-1/);
    expect(await getConnectionHealth(h.ctx, h.propertyId)).toEqual([]);
  });
});
