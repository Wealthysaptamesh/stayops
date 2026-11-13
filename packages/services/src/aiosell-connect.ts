/**
 * Connects one hotel to Aiosell. Unlike Channex, Aiosell's PMS API has no calls that create rooms or rate plans: the
 * PMS names them in every update and Aiosell's team maps those names to the channels. So StayOps names each room type
 * by its own code, and each public rate plan as `<room code>-<plan code>`, and returns that list to hand to Aiosell.
 * Corporate and group plans never go to channels. A year of rates and availability is then queued, the longest range
 * the documentation's examples suggest; Aiosell documents no horizon.
 *
 * Nothing is sent from here. The queued sync goes out on the next pass, so connect only once Aiosell confirms the mapping.
 */
import { schema, withTenant } from '@stayops/db';
import { addDays, localDateInZone } from '@stayops/domain';
import { and, eq } from 'drizzle-orm';
import type { Ctx } from './context';
import { queueFullSync } from './distribution';
import { conflict, invalid, notFound } from './errors';
import { audit } from './support';

export const AIOSELL_FULL_SYNC_DAYS = 365;

export interface AiosellCodes {
  roomCode: string;
  rateplanCode: string;
}

export async function connectAiosell(ctx: Ctx, input: { propertyId: string; hotelCode: string }): Promise<{ connectionId: string; mappings: number; codes: AiosellCodes[] }> {
  const hotelCode = input.hotelCode.trim();
  if (!hotelCode) throw invalid('hotel_code_required', 'Give the hotel code Aiosell assigned');

  const { connectionId, codes, timezone, businessDate } = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) throw notFound('Property');
    const [existing] = await tx.select({ id: schema.channelConnections.id }).from(schema.channelConnections).where(and(eq(schema.channelConnections.propertyId, input.propertyId), eq(schema.channelConnections.provider, 'aiosell')));
    if (existing) throw conflict('already_connected', 'This hotel is already connected to Aiosell');
    const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const types = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, input.propertyId)).orderBy(schema.roomTypes.sortOrder);
    const products = await tx.select().from(schema.sellableProducts).where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.kind, 'room_type')));
    const plans = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, input.propertyId), eq(schema.ratePlans.kind, 'public'), eq(schema.ratePlans.active, true)));
    const mappings = types.flatMap((t) => {
      const product = products.find((p) => p.roomTypeId === t.id);
      return product ? plans.map((p) => ({ roomTypeId: t.id, ratePlanId: p.id, productId: product.id, externalRoomId: t.code, externalRateId: `${t.code}-${p.code}` })) : [];
    });
    const [row] = await tx
      .insert(schema.channelConnections)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, provider: 'aiosell', displayName: 'Aiosell', simulated: false, externalRef: hotelCode, state: mappings.length ? 'live' : 'mapping_required' })
      .returning({ id: schema.channelConnections.id });
    const id = row?.id as string;
    if (mappings.length) await tx.insert(schema.channelMappings).values(mappings.map((m) => ({ tenantId: ctx.tenantId, connectionId: id, ...m })));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'channel.connect', entityType: 'channel_connection', entityId: id, summary: { provider: 'aiosell', hotelCode, mappings: mappings.length } });
    return { connectionId: id, codes: mappings.map((m) => ({ roomCode: m.externalRoomId, rateplanCode: m.externalRateId })), timezone: property.timezone, businessDate: state?.businessDate as string };
  });

  if (codes.length) {
    // A hotel whose close has lagged must not publish dates that have already passed.
    const today = localDateInZone(ctx.clock.now(), timezone);
    const from = businessDate > today ? businessDate : today;
    await queueFullSync(ctx, { connectionId, from, to: addDays(from, AIOSELL_FULL_SYNC_DAYS) });
  }
  return { connectionId, mappings: codes.length, codes };
}
