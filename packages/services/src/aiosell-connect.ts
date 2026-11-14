/**
 * Connects one hotel to Aiosell. Aiosell's PMS API has no calls that create rooms or rate plans: the hotel's room types
 * and plans are set up in Aiosell, and its property details call lists their codes. Those codes are case-sensitive and
 * Aiosell ignores an unknown one while still answering "success", so StayOps maps each room type and public rate plan to
 * the exact codes Aiosell lists (see aiosell-codes.ts) and refuses to connect if any room type has no match. Corporate
 * and group plans never go to channels. A year of rates and availability is then queued.
 *
 * Only the property details are read from Aiosell here. The queued sync goes out on the next pass.
 */
import type { AiosellClient } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { addDays, localDateInZone } from '@stayops/domain';
import { and, eq } from 'drizzle-orm';
import { matchAiosellCodes } from './aiosell-codes';
import type { Ctx } from './context';
import { queueFullSync } from './distribution';
import { conflict, invalid, notFound } from './errors';
import { audit } from './support';

export const AIOSELL_FULL_SYNC_DAYS = 365;

export interface AiosellCodes {
  roomCode: string;
  rateplanCode: string;
}

export async function connectAiosell(
  ctx: Ctx,
  input: { propertyId: string; hotelCode: string; client: AiosellClient; mealPlans?: Record<string, string> },
): Promise<{ connectionId: string; mappings: number; codes: AiosellCodes[]; skipped: string[] }> {
  const hotelCode = input.hotelCode.trim();
  if (!hotelCode) throw invalid('hotel_code_required', 'Give the hotel code Aiosell assigned');
  const details = await input.client.propertyDetails(hotelCode);
  if (!details.ok) throw new Error(`Aiosell did not list the hotel's codes. Nothing was recorded in StayOps. ${details.error}`);

  const { connectionId, codes, skipped, timezone, businessDate } = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) throw notFound('Property');
    const [existing] = await tx.select({ id: schema.channelConnections.id }).from(schema.channelConnections).where(and(eq(schema.channelConnections.propertyId, input.propertyId), eq(schema.channelConnections.provider, 'aiosell')));
    if (existing) throw conflict('already_connected', 'This hotel is already connected to Aiosell');
    const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const types = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, input.propertyId)).orderBy(schema.roomTypes.sortOrder);
    const products = await tx.select().from(schema.sellableProducts).where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.kind, 'room_type')));
    const plans = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, input.propertyId), eq(schema.ratePlans.kind, 'public'), eq(schema.ratePlans.active, true)));

    const sold = types.filter((t) => products.some((p) => p.roomTypeId === t.id));
    const match = matchAiosellCodes({ types: sold, plans, rooms: details.rooms, mealPlans: input.mealPlans });
    if (match.missing.length) throw invalid('aiosell_codes_unmatched', `Aiosell has no match for: ${match.missing.join('; ')}. Set these up in Aiosell, or give the meal plans, then connect again.`);
    const mappings = match.pairs.map((p) => ({ ...p, productId: products.find((x) => x.roomTypeId === p.roomTypeId)!.id }));

    const [row] = await tx
      .insert(schema.channelConnections)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, provider: 'aiosell', displayName: 'Aiosell', simulated: false, externalRef: hotelCode, state: mappings.length ? 'live' : 'mapping_required' })
      .returning({ id: schema.channelConnections.id });
    const id = row?.id as string;
    if (mappings.length) await tx.insert(schema.channelMappings).values(mappings.map((m) => ({ tenantId: ctx.tenantId, connectionId: id, ...m })));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'channel.connect', entityType: 'channel_connection', entityId: id, summary: { provider: 'aiosell', hotelCode, mappings: mappings.length } });
    return { connectionId: id, codes: mappings.map((m) => ({ roomCode: m.externalRoomId, rateplanCode: m.externalRateId })), skipped: match.skipped, timezone: property.timezone, businessDate: state?.businessDate as string };
  });

  if (codes.length) {
    // A hotel whose close has lagged must not publish dates that have already passed.
    const today = localDateInZone(ctx.clock.now(), timezone);
    const from = businessDate > today ? businessDate : today;
    await queueFullSync(ctx, { connectionId, from, to: addDays(from, AIOSELL_FULL_SYNC_DAYS) });
  }
  return { connectionId, mappings: codes.length, codes, skipped };
}
