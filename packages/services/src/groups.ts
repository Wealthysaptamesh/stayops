import { schema, withTenant } from '@stayops/db';
import { businessDateFor, computeTax, eachNight, selectTaxRule, type ReservationStatus } from '@stayops/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence } from './close-fence';
import { conflict, invalid, notFound } from './errors';
import { allocate, loadProduct, refreshInventoryDays, releaseClaims } from './inventory/allocator';
import { assertNotEntireOnly } from './inventory/linked';
import { loadProperty } from './property';
import { loadTaxRules, type PricedNight } from './quotes';
import { createReservationTx, type CreatedReservation } from './reservations';
import { audit, emit, idempotent, rowsOf } from './support';

export interface GroupBlockInput {
  propertyId: string;
  name: string;
  contactName: string;
  companyId?: string;
  roomTypeId: string;
  from: string;
  to: string;
  quantity: number;
  negotiatedNetMinor: number;
  releaseOn: string;
}

/**
 * Claims the rooms now through the normal allocator, so a block is counted exactly once and competes with every other
 * sale. The negotiated price lives on the block and never touches public rates.
 */
export async function createGroupBlock(ctx: Ctx, input: GroupBlockInput): Promise<{ id: string }> {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw invalid('invalid_quantity', 'Block at least one room');
  if (!Number.isInteger(input.negotiatedNetMinor) || input.negotiatedNetMinor <= 0) throw invalid('invalid_amount', 'The negotiated rate must be positive');
  if (input.to <= input.from) throw invalid('invalid_dates', 'The end date must be after the start date');
  if (input.releaseOn > input.from) throw invalid('invalid_dates', 'Unpicked rooms must be released on or before the arrival date');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await closeFence(tx, ctx, input.propertyId);
    const [product] = await tx
      .select()
      .from(schema.sellableProducts)
      .where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.roomTypeId, input.roomTypeId), eq(schema.sellableProducts.kind, 'room_type')));
    if (!product) throw notFound('Room type');
    await assertNotEntireOnly(tx, ctx, input.propertyId, product.id, input.from, input.to);

    let [plan] = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, input.propertyId), eq(schema.ratePlans.kind, 'group')));
    if (!plan) {
      [plan] = await tx.insert(schema.ratePlans).values({ tenantId: ctx.tenantId, propertyId: input.propertyId, code: 'GROUP', name: 'Group contract', kind: 'group', protected: true }).returning();
    }

    const [block] = await tx
      .insert(schema.groupBlocks)
      .values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        name: input.name,
        contactName: input.contactName,
        companyId: input.companyId,
        roomTypeId: input.roomTypeId,
        ratePlanId: plan?.id as string,
        fromDate: input.from,
        toDate: input.to,
        quantity: input.quantity,
        negotiatedNetMinor: input.negotiatedNetMinor,
        releaseOn: input.releaseOn,
        createdBy: ctx.actor,
      })
      .returning({ id: schema.groupBlocks.id });
    const id = block?.id as string;
    const info = await loadProduct(tx, ctx, product.id);
    for (let i = 0; i < input.quantity; i++) {
      await allocate(tx, ctx, { propertyId: input.propertyId, product: info, from: input.from, to: input.to, owner: { type: 'group_block', id } });
    }
    await emit(tx, ctx, { propertyId: input.propertyId, type: 'inventory.changed', aggregateId: id, payload: { from: input.from, to: input.to, roomTypeId: input.roomTypeId } });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'group.block', entityType: 'group_block', entityId: id, summary: { name: input.name, quantity: input.quantity, from: input.from, to: input.to, negotiatedNetMinor: input.negotiatedNetMinor } });
    return { id };
  });
}

export interface PickupInput {
  blockId: string;
  guest: { fullName: string; phone?: string; email?: string };
  adults: number;
  children: number;
  idempotencyKey: string;
}

/** Moves one room's claims from the block to a reservation in one transaction. No second claim is ever created. */
export async function pickupGroupRoom(ctx: Ctx, input: PickupInput): Promise<CreatedReservation> {
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'group.pickup', idempotencyKey, body, async () => {
      const [peek] = await tx.select({ propertyId: schema.groupBlocks.propertyId }).from(schema.groupBlocks).where(eq(schema.groupBlocks.id, input.blockId));
      if (!peek) throw notFound('Group block');
      await closeFence(tx, ctx, peek.propertyId);
      const [block] = await tx.select().from(schema.groupBlocks).where(eq(schema.groupBlocks.id, input.blockId)).for('update');
      if (!block) throw notFound('Group block');
      if (block.status !== 'open') throw conflict('block_released', 'This block has been released. Book the guest normally.');
      const [roomType] = await tx.select({ maxOccupancy: schema.roomTypes.maxOccupancy }).from(schema.roomTypes).where(eq(schema.roomTypes.id, block.roomTypeId));
      if (roomType && input.adults + input.children > roomType.maxOccupancy) throw invalid('over_capacity', `This room sleeps at most ${roomType.maxOccupancy} guests`);

      const [unpicked] = rowsOf<{ room_id: string }>(
        await tx.execute(sql`SELECT c.room_id FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
          WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.owner_type = 'group_block' AND c.owner_id = ${block.id}::uuid
          GROUP BY c.room_id, r.number ORDER BY r.number LIMIT 1`),
      );
      if (!unpicked) throw conflict('block_fully_picked_up', 'Every room in this block has been picked up');

      const [product] = await tx
        .select({ id: schema.sellableProducts.id })
        .from(schema.sellableProducts)
        .where(and(eq(schema.sellableProducts.propertyId, block.propertyId), eq(schema.sellableProducts.roomTypeId, block.roomTypeId), eq(schema.sellableProducts.kind, 'room_type')));
      const rules = await loadTaxRules(tx, ctx, block.propertyId);
      const pricedNights: PricedNight[] = eachNight(block.fromDate, block.toDate).map((stayDate) => {
        const rule = selectTaxRule(rules, 'room', stayDate, block.negotiatedNetMinor);
        if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for room charges on ${stayDate}`);
        const tax = computeTax(block.negotiatedNetMinor, rule);
        return { stayDate, baseMinor: block.negotiatedNetMinor, supplementMinor: 0, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, tax };
      });
      const created = await createReservationTx(
        tx,
        ctx,
        {
          propertyId: block.propertyId,
          source: 'other',
          guest: input.guest,
          payerType: block.companyId ? 'company' : 'guest',
          companyId: block.companyId ?? undefined,
          leadSource: `Group: ${block.name}`,
          items: [{ productId: product?.id as string, ratePlanId: block.ratePlanId, checkIn: block.fromDate, checkOut: block.toDate, adults: input.adults, children: input.children }],
          idempotencyKey,
        },
        { allocateInventory: false, pricedNights },
      );
      const itemId = created.itemIds[0] as string;
      const moved = rowsOf<{ stay_date: string }>(
        await tx.execute(sql`UPDATE room_night_claims SET owner_type = 'reservation_item', owner_id = ${itemId}::uuid
          WHERE tenant_id = ${ctx.tenantId}::uuid AND owner_type = 'group_block' AND owner_id = ${block.id}::uuid AND room_id = ${unpicked.room_id}::uuid
          RETURNING stay_date`),
      );
      await tx.insert(schema.assignmentSegments).values({ tenantId: ctx.tenantId, propertyId: block.propertyId, itemId, roomId: unpicked.room_id, fromDate: block.fromDate, toDate: block.toDate });
      await tx.update(schema.reservations).set({ groupBlockId: block.id }).where(eq(schema.reservations.id, created.reservationId));
      await refreshInventoryDays(tx, ctx, block.propertyId, [block.roomTypeId], moved.map((m) => String(m.stay_date).slice(0, 10)));
      await audit(tx, ctx, { propertyId: block.propertyId, action: 'group.pickup', entityType: 'group_block', entityId: block.id, summary: { reservation: created.code } });
      return created;
    }),
  );
}

async function releaseBlockTx(tx: Parameters<Parameters<typeof withTenant>[2]>[0], ctx: Ctx, block: typeof schema.groupBlocks.$inferSelect, reason: string): Promise<void> {
  await tx.update(schema.groupBlocks).set({ status: 'released', releaseReason: reason, version: sql`${schema.groupBlocks.version} + 1` }).where(eq(schema.groupBlocks.id, block.id));
  await releaseClaims(tx, ctx, block.propertyId, { type: 'group_block', id: block.id });
  await emit(tx, ctx, { propertyId: block.propertyId, type: 'inventory.changed', aggregateId: block.id, payload: { from: block.fromDate, to: block.toDate, roomTypeId: block.roomTypeId } });
  await audit(tx, ctx, { propertyId: block.propertyId, action: 'group.release', entityType: 'group_block', entityId: block.id, reason });
}

export async function releaseUnpicked(ctx: Ctx, input: { blockId: string; reason: string }): Promise<void> {
  if (!input.reason.trim()) throw invalid('reason_required', 'A reason is required');
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.groupBlocks.propertyId }).from(schema.groupBlocks).where(eq(schema.groupBlocks.id, input.blockId));
    if (!peek) throw notFound('Group block');
    await closeFence(tx, ctx, peek.propertyId);
    const [block] = await tx.select().from(schema.groupBlocks).where(eq(schema.groupBlocks.id, input.blockId)).for('update');
    if (!block) throw notFound('Group block');
    if (block.status !== 'open') throw conflict('block_released', 'This block has already been released');
    await releaseBlockTx(tx, ctx, block, input.reason);
  });
}

/** After the release date, rooms nobody picked up go back on sale. Picked-up guests are untouched. */
export async function expireGroupBlocks(ctx: Ctx, propertyId: string): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await closeFence(tx, ctx, propertyId);
    const property = await loadProperty(tx, ctx, propertyId);
    const today = businessDateFor(ctx.clock.now(), property.timezone, property.cutoverTime);
    const due = await tx
      .select()
      .from(schema.groupBlocks)
      .where(and(eq(schema.groupBlocks.propertyId, propertyId), eq(schema.groupBlocks.status, 'open'), sql`${schema.groupBlocks.releaseOn} < ${today}::date`))
      .for('update', { skipLocked: true });
    for (const block of due) await releaseBlockTx(tx, ctx, block, `Release date ${block.releaseOn} passed`);
    return due.length;
  });
}

export interface GroupView {
  id: string;
  name: string;
  contactName: string;
  roomTypeId: string;
  roomTypeName: string;
  from: string;
  to: string;
  negotiatedNetMinor: number;
  releaseOn: string;
  status: string;
  blocked: number;
  pickedUp: number;
  unpicked: number;
  roomingList: Array<{ reservationId: string; code: string; guestName: string; status: ReservationStatus; rooms: string[] }>;
}

export async function getGroup(ctx: Ctx, blockId: string): Promise<GroupView> {
  const all = await listGroups(ctx, { blockId });
  const found = all[0];
  if (!found) throw notFound('Group block');
  return found;
}

export async function listGroups(ctx: Ctx, input: { propertyId?: string; blockId?: string }): Promise<GroupView[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const blocks = await tx
      .select({ block: schema.groupBlocks, typeName: schema.roomTypes.name })
      .from(schema.groupBlocks)
      .innerJoin(schema.roomTypes, eq(schema.roomTypes.id, schema.groupBlocks.roomTypeId))
      .where(and(input.propertyId ? eq(schema.groupBlocks.propertyId, input.propertyId) : undefined, input.blockId ? eq(schema.groupBlocks.id, input.blockId) : undefined))
      .orderBy(asc(schema.groupBlocks.fromDate));
    const out: GroupView[] = [];
    for (const { block, typeName } of blocks) {
      const list = rowsOf<{ id: string; code: string; guest: string; status: ReservationStatus; rooms: string[] | null }>(
        await tx.execute(sql`
          SELECT r.id, r.code, g.full_name AS guest, r.status,
            (SELECT array_agg(DISTINCT rm.number) FROM reservation_items i
               JOIN assignment_segments s ON s.tenant_id = i.tenant_id AND s.item_id = i.id
               JOIN rooms rm ON rm.tenant_id = s.tenant_id AND rm.id = s.room_id
             WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id) AS rooms
          FROM reservations r JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.group_block_id = ${block.id}::uuid ORDER BY g.full_name`),
      );
      const [{ n: unpicked } = { n: 0 }] = rowsOf<{ n: number }>(
        await tx.execute(sql`SELECT count(DISTINCT room_id) AS n FROM room_night_claims WHERE tenant_id = ${ctx.tenantId}::uuid AND owner_type = 'group_block' AND owner_id = ${block.id}::uuid`),
      );
      out.push({
        id: block.id,
        name: block.name,
        contactName: block.contactName,
        roomTypeId: block.roomTypeId,
        roomTypeName: typeName,
        from: block.fromDate,
        to: block.toDate,
        negotiatedNetMinor: block.negotiatedNetMinor,
        releaseOn: block.releaseOn,
        status: block.status,
        blocked: block.quantity,
        pickedUp: list.length,
        unpicked,
        roomingList: list.map((r) => ({ reservationId: r.id, code: r.code, guestName: r.guest, status: r.status, rooms: r.rooms ?? [] })),
      });
    }
    return out;
  });
}
