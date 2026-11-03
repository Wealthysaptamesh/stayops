import { schema, withTenant } from '@stayops/db';
import { eachNight } from '@stayops/domain';
import { and, eq } from 'drizzle-orm';
import { closeFence } from '../close-fence';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { audit, emit } from '../support';
import { clearRoom, lockInventory, refreshInventoryDays, releaseClaims } from './allocator';

export interface MaintenanceInput {
  propertyId: string;
  roomId: string;
  from: string;
  to: string;
  reason: string;
}

/** Out-of-order uses the same claims as sales. It blocks availability and creates no revenue. */
export async function createMaintenanceBlock(ctx: Ctx, input: MaintenanceInput): Promise<{ id: string }> {
  if (input.to <= input.from) throw invalid('invalid_dates', 'The end date must be after the start date');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    // Clearing the room can move reservations, so this takes the fence like anything else that does.
    await closeFence(tx, ctx, input.propertyId);
    const nights = eachNight(input.from, input.to);
    const [room] = await tx.select().from(schema.rooms).where(and(eq(schema.rooms.id, input.roomId), eq(schema.rooms.propertyId, input.propertyId)));
    if (!room) throw notFound('Room');
    await lockInventory(tx, ctx, input.propertyId, [room.roomTypeId], nights);
    if (!(await clearRoom(tx, ctx, input.propertyId, room.roomTypeId, room.id, input.from, input.to))) {
      throw conflict('inventory_conflict', `Room ${room.number} is occupied or promised on these dates and cannot be moved automatically`);
    }
    const [block] = await tx
      .insert(schema.maintenanceBlocks)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, roomId: room.id, fromDate: input.from, toDate: input.to, reason: input.reason, createdBy: ctx.actor })
      .returning({ id: schema.maintenanceBlocks.id });
    const id = block?.id as string;
    await tx.insert(schema.roomNightClaims).values(
      nights.map((stayDate) => ({ tenantId: ctx.tenantId, propertyId: input.propertyId, roomId: room.id, stayDate, ownerType: 'maintenance' as const, ownerId: id })),
    );
    await refreshInventoryDays(tx, ctx, input.propertyId, [room.roomTypeId], nights);
    await emit(tx, ctx, { propertyId: input.propertyId, type: 'inventory.changed', aggregateId: id, payload: { from: input.from, to: input.to, roomTypeId: room.roomTypeId } });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'maintenance.create', entityType: 'maintenance_block', entityId: id, summary: { room: room.number, from: input.from, to: input.to }, reason: input.reason });
    return { id };
  });
}

export async function releaseMaintenanceBlock(ctx: Ctx, blockId: string): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.maintenanceBlocks.propertyId }).from(schema.maintenanceBlocks).where(eq(schema.maintenanceBlocks.id, blockId));
    if (!peek) throw notFound('Active maintenance block');
    await closeFence(tx, ctx, peek.propertyId);
    const [block] = await tx
      .update(schema.maintenanceBlocks)
      .set({ status: 'released', releasedAt: ctx.clock.now() })
      .where(and(eq(schema.maintenanceBlocks.id, blockId), eq(schema.maintenanceBlocks.status, 'active')))
      .returning();
    if (!block) throw notFound('Active maintenance block');
    await releaseClaims(tx, ctx, block.propertyId, { type: 'maintenance', id: block.id });
    await emit(tx, ctx, { propertyId: block.propertyId, type: 'inventory.changed', aggregateId: block.id, payload: { from: block.fromDate, to: block.toDate } });
    await audit(tx, ctx, { propertyId: block.propertyId, action: 'maintenance.release', entityType: 'maintenance_block', entityId: block.id });
  });
}
