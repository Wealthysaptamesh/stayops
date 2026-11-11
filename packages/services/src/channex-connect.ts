/**
 * Connects one hotel to Channex. The hotel, each room type and each public rate plan are created in Channex through
 * its API, so they are mapped to StayOps from the start (Channex's PMS guide recommends this). Corporate and group
 * plans never go to channels. A full sync of 500 days is then queued, as Channex certification expects.
 *
 * Channex is written to first. If it refuses part of the setup, nothing is recorded in StayOps, and the error names
 * what was already created in Channex so it can be removed there.
 */
import { channexCreate, type ChannexClient } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { addDays, localDateInZone } from '@stayops/domain';
import { and, eq } from 'drizzle-orm';
import type { Ctx } from './context';
import { queueFullSync } from './distribution';
import { conflict, notFound } from './errors';
import { audit } from './support';

/** Channex's full sync covers 500 days. */
export const CHANNEX_FULL_SYNC_DAYS = 500;

interface Plan {
  roomTypeId: string;
  roomTypeName: string;
  rooms: number;
  baseOccupancy: number;
  maxOccupancy: number;
  productId: string;
}

export async function connectChannex(ctx: Ctx, input: { propertyId: string; client: ChannexClient }): Promise<{ connectionId: string; channexPropertyId: string; mappings: number }> {
  const setup = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) throw notFound('Property');
    const [existing] = await tx.select({ id: schema.channelConnections.id }).from(schema.channelConnections).where(and(eq(schema.channelConnections.propertyId, input.propertyId), eq(schema.channelConnections.provider, 'channex')));
    if (existing) throw conflict('already_connected', 'This hotel is already connected to Channex');
    const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const types = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, input.propertyId)).orderBy(schema.roomTypes.sortOrder);
    const rooms = await tx.select({ roomTypeId: schema.rooms.roomTypeId }).from(schema.rooms).where(and(eq(schema.rooms.propertyId, input.propertyId), eq(schema.rooms.active, true)));
    const products = await tx.select().from(schema.sellableProducts).where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.kind, 'room_type')));
    const ratePlans = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, input.propertyId), eq(schema.ratePlans.kind, 'public'), eq(schema.ratePlans.active, true)));
    const plans: Plan[] = types.flatMap((t) => {
      const product = products.find((p) => p.roomTypeId === t.id);
      const count = rooms.filter((r) => r.roomTypeId === t.id).length;
      return product && count ? [{ roomTypeId: t.id, roomTypeName: t.name, rooms: count, baseOccupancy: t.baseOccupancy, maxOccupancy: t.maxOccupancy, productId: product.id }] : [];
    });
    return { property, businessDate: state?.businessDate as string, plans, ratePlans };
  });

  const created: string[] = [];
  const mappings: Array<{ roomTypeId: string; ratePlanId: string; productId: string; externalRoomId: string; externalRateId: string }> = [];
  let channexPropertyId: string;
  try {
    channexPropertyId = await channexCreate(input.client, 'properties', 'property', { title: setup.property.name, currency: setup.property.currency, timezone: setup.property.timezone, property_type: 'hotel' });
    created.push(`property ${channexPropertyId}`);
    for (const plan of setup.plans) {
      const roomTypeId = await channexCreate(input.client, 'room_types', 'room_type', { property_id: channexPropertyId, title: plan.roomTypeName, count_of_rooms: plan.rooms, occ_adults: plan.maxOccupancy, occ_children: 0, occ_infants: 0 });
      created.push(`room type ${roomTypeId}`);
      for (const rate of setup.ratePlans) {
        // Priced per room at the base occupancy. Extra-person supplements are not sent to channels yet.
        const ratePlanId = await channexCreate(input.client, 'rate_plans', 'rate_plan', { property_id: channexPropertyId, room_type_id: roomTypeId, title: rate.name, sell_mode: 'per_room', currency: setup.property.currency, options: [{ occupancy: plan.baseOccupancy, is_primary: true }] });
        created.push(`rate plan ${ratePlanId}`);
        mappings.push({ roomTypeId: plan.roomTypeId, ratePlanId: rate.id, productId: plan.productId, externalRoomId: roomTypeId, externalRateId: ratePlanId });
      }
    }
  } catch (err) {
    const made = created.length ? ` Already created in Channex: ${created.join(', ')}.` : '';
    throw new Error(`Connecting to Channex stopped. Nothing was recorded in StayOps.${made} Cause: ${(err as Error).message}`, { cause: err });
  }

  const connectionId = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx
      .insert(schema.channelConnections)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, provider: 'channex', displayName: 'Channex', simulated: false, externalRef: channexPropertyId, state: mappings.length ? 'live' : 'mapping_required' })
      .returning({ id: schema.channelConnections.id });
    const id = row?.id as string;
    if (mappings.length) await tx.insert(schema.channelMappings).values(mappings.map((m) => ({ tenantId: ctx.tenantId, connectionId: id, ...m })));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'channel.connect', entityType: 'channel_connection', entityId: id, summary: { provider: 'channex', channexPropertyId, mappings: mappings.length } });
    return id;
  });
  if (mappings.length) {
    // A hotel whose close has lagged must not publish dates that Channex already considers past.
    const today = localDateInZone(ctx.clock.now(), setup.property.timezone);
    const from = setup.businessDate > today ? setup.businessDate : today;
    await queueFullSync(ctx, { connectionId, from, to: addDays(from, CHANNEX_FULL_SYNC_DAYS) });
  }
  return { connectionId, channexPropertyId, mappings: mappings.length };
}
