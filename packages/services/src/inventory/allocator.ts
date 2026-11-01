import { isUniqueViolation, schema, type Tx } from '@stayops/db';
import { addDays, diffDays, eachNight, type ClaimOwnerType } from '@stayops/domain';
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { arrayParam, audit, emit, rowsOf } from '../support';

export interface OwnerRef {
  type: ClaimOwnerType;
  id: string;
}

export interface ProductInfo {
  id: string;
  kind: 'room_type' | 'fixed_combination' | 'buyout';
  code: string;
  name: string;
  roomTypeId: string | null;
  /** Rooms a fixed product must occupy. Empty for a pooled room-type product, which needs any one of its rooms. */
  requiredRoomIds: string[];
  roomTypeIds: string[];
}

export async function loadProduct(tx: Tx, ctx: Ctx, productId: string): Promise<ProductInfo> {
  const [p] = await tx.select().from(schema.sellableProducts).where(eq(schema.sellableProducts.id, productId));
  if (!p) throw notFound('Product');
  if (p.kind === 'room_type') {
    return { id: p.id, kind: p.kind, code: p.code, name: p.name, roomTypeId: p.roomTypeId, requiredRoomIds: [], roomTypeIds: [p.roomTypeId as string] };
  }
  const rooms = rowsOf<{ room_id: string; room_type_id: string }>(
    await tx.execute(sql`SELECT pr.room_id, r.room_type_id FROM product_resources pr
      JOIN rooms r ON r.tenant_id = pr.tenant_id AND r.id = pr.room_id
      WHERE pr.tenant_id = ${ctx.tenantId}::uuid AND pr.product_id = ${productId}::uuid ORDER BY pr.room_id`),
  );
  return {
    id: p.id,
    kind: p.kind,
    code: p.code,
    name: p.name,
    roomTypeId: p.roomTypeId,
    requiredRoomIds: rooms.map((r) => r.room_id),
    roomTypeIds: [...new Set(rooms.map((r) => r.room_type_id))],
  };
}

/** Locks room-type date rows in a deterministic order so overlapping sales serialize instead of deadlocking. */
export async function lockInventory(tx: Tx, ctx: Ctx, propertyId: string, roomTypeIds: readonly string[], dates: readonly string[]): Promise<void> {
  const types = [...new Set(roomTypeIds)].sort();
  const days = [...new Set(dates)].sort();
  if (!types.length || !days.length) return;
  await tx.execute(sql`
    INSERT INTO inventory_days (tenant_id, property_id, room_type_id, stay_date)
    SELECT ${ctx.tenantId}::uuid, ${propertyId}::uuid, t, d
    FROM unnest(${arrayParam(types)}::uuid[]) AS t, unnest(${arrayParam(days)}::date[]) AS d
    ORDER BY t, d
    ON CONFLICT DO NOTHING`);
  await tx.execute(sql`
    SELECT 1 FROM inventory_days
    WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid
      AND room_type_id = ANY(${arrayParam(types)}::uuid[]) AND stay_date = ANY(${arrayParam(days)}::date[])
    ORDER BY room_type_id, stay_date
    FOR UPDATE`);
}

/** Recounts the projection from claims. Claims stay authoritative; the projection never accumulates drift. */
export async function refreshInventoryDays(tx: Tx, ctx: Ctx, propertyId: string, roomTypeIds: readonly string[], dates: readonly string[]): Promise<void> {
  const types = [...new Set(roomTypeIds)];
  const days = [...new Set(dates)];
  if (!types.length || !days.length) return;
  await tx.execute(sql`
    INSERT INTO inventory_days (tenant_id, property_id, room_type_id, stay_date)
    SELECT ${ctx.tenantId}::uuid, ${propertyId}::uuid, t, d
    FROM unnest(${arrayParam(types)}::uuid[]) AS t, unnest(${arrayParam(days)}::date[]) AS d
    ORDER BY t, d
    ON CONFLICT DO NOTHING`);
  await tx.execute(sql`
    UPDATE inventory_days d SET
      capacity = (SELECT count(*) FROM rooms r WHERE r.tenant_id = d.tenant_id AND r.room_type_id = d.room_type_id AND r.active),
      out_of_order = c.ooo, committed = c.committed, holds = c.holds, version = d.version + 1
    FROM (
      SELECT t AS room_type_id, n AS stay_date,
        count(cl.id) FILTER (WHERE cl.owner_type = 'maintenance') AS ooo,
        count(cl.id) FILTER (WHERE cl.owner_type IN ('reservation_item', 'group_block')) AS committed,
        count(cl.id) FILTER (WHERE cl.owner_type = 'hold') AS holds
      FROM unnest(${arrayParam(types)}::uuid[]) AS t
      CROSS JOIN unnest(${arrayParam(days)}::date[]) AS n
      LEFT JOIN rooms r ON r.tenant_id = ${ctx.tenantId}::uuid AND r.room_type_id = t
      LEFT JOIN room_night_claims cl ON cl.tenant_id = r.tenant_id AND cl.room_id = r.id AND cl.stay_date = n
      GROUP BY t, n
    ) c
    WHERE d.tenant_id = ${ctx.tenantId}::uuid AND d.property_id = ${propertyId}::uuid
      AND d.room_type_id = c.room_type_id AND d.stay_date = c.stay_date`);
}

/** Frees claims of expired holds that touch these room types and dates. */
export async function sweepExpiredHolds(tx: Tx, ctx: Ctx, propertyId: string, roomTypeIds: readonly string[], from: string, to: string): Promise<void> {
  const expired = rowsOf<{ id: string; from_date: string; to_date: string; product_id: string }>(
    await tx.execute(sql`
      UPDATE inventory_holds h SET status = 'expired'
      WHERE h.tenant_id = ${ctx.tenantId}::uuid AND h.property_id = ${propertyId}::uuid AND h.status = 'active'
        AND h.expires_at <= ${ctx.clock.now()} AND h.from_date < ${to}::date AND h.to_date > ${from}::date
        AND EXISTS (
          SELECT 1 FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
          WHERE c.tenant_id = h.tenant_id AND c.owner_type = 'hold' AND c.owner_id = h.id
            AND r.room_type_id = ANY(${arrayParam([...roomTypeIds])}::uuid[]))
      RETURNING h.id, h.from_date, h.to_date, h.product_id`),
  );
  for (const hold of expired) {
    await releaseClaims(tx, ctx, propertyId, { type: 'hold', id: hold.id });
    await emit(tx, ctx, { propertyId, type: 'inventory.changed', aggregateId: hold.id, payload: { from: String(hold.from_date).slice(0, 10), to: String(hold.to_date).slice(0, 10), productId: hold.product_id } });
  }
}

/** Releases an owner's claims, optionally only from a date onward. Other owners' claims are untouched. */
export async function releaseClaims(tx: Tx, ctx: Ctx, propertyId: string, owner: OwnerRef, fromDate?: string): Promise<{ roomIds: string[]; dates: string[] }> {
  // The same locks a sale takes, before the claims change, so the recount below cannot miss a concurrent sale.
  const affected = rowsOf<{ stay_date: string; room_type_id: string }>(
    await tx.execute(sql`
      SELECT c.stay_date, r.room_type_id FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
      WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid AND c.owner_type = ${owner.type} AND c.owner_id = ${owner.id}::uuid
        ${fromDate ? sql`AND c.stay_date >= ${fromDate}::date` : sql``}`),
  );
  await lockInventory(tx, ctx, propertyId, affected.map((a) => a.room_type_id), affected.map((a) => a.stay_date));
  const removed = rowsOf<{ room_id: string; stay_date: string; room_type_id: string }>(
    await tx.execute(sql`
      DELETE FROM room_night_claims c USING rooms r
      WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid
        AND c.owner_type = ${owner.type} AND c.owner_id = ${owner.id}::uuid
        AND r.tenant_id = c.tenant_id AND r.id = c.room_id
        ${fromDate ? sql`AND c.stay_date >= ${fromDate}::date` : sql``}
      RETURNING c.room_id, c.stay_date, r.room_type_id`),
  );
  const dates = [...new Set(removed.map((r) => r.stay_date))];
  await refreshInventoryDays(tx, ctx, propertyId, removed.map((r) => r.room_type_id), dates);
  return { roomIds: [...new Set(removed.map((r) => r.room_id))], dates };
}

async function insertClaims(tx: Tx, ctx: Ctx, propertyId: string, roomIds: readonly string[], nights: readonly string[], owner: OwnerRef): Promise<void> {
  try {
    await tx.insert(schema.roomNightClaims).values(
      roomIds.flatMap((roomId) =>
        nights.map((stayDate) => ({ tenantId: ctx.tenantId, propertyId, roomId, stayDate, ownerType: owner.type, ownerId: owner.id })),
      ),
    );
  } catch (err) {
    if (isUniqueViolation(err, 'room_night_claims_uq')) {
      throw conflict('inventory_conflict', 'That room was just taken for one of these nights.');
    }
    throw err;
  }
}

interface ClaimRow {
  room_id: string;
  stay_date: string;
  owner_type: ClaimOwnerType;
  owner_id: string;
  assignment_fixed: boolean | null;
  item_status: string | null;
  check_in: string | null;
  check_out: string | null;
}

async function claimsForType(tx: Tx, ctx: Ctx, propertyId: string, roomTypeId: string, from: string, to: string): Promise<ClaimRow[]> {
  return rowsOf<ClaimRow>(
    await tx.execute(sql`
      SELECT c.room_id, c.stay_date, c.owner_type, c.owner_id, i.assignment_fixed, i.status AS item_status, i.check_in, i.check_out
      FROM room_night_claims c
      JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
      LEFT JOIN reservation_items i ON c.owner_type = 'reservation_item' AND i.tenant_id = c.tenant_id AND i.id = c.owner_id
      WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid AND r.room_type_id = ${roomTypeId}::uuid
        AND c.stay_date >= ${from}::date AND c.stay_date < ${to}::date`),
  );
}

async function activeRooms(tx: Tx, ctx: Ctx, roomTypeId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: schema.rooms.id })
    .from(schema.rooms)
    .where(and(eq(schema.rooms.tenantId, ctx.tenantId), eq(schema.rooms.roomTypeId, roomTypeId), eq(schema.rooms.active, true)))
    .orderBy(schema.rooms.number);
  return rows.map((r) => r.id);
}

const isFlexible = (c: ClaimRow) =>
  c.owner_type === 'reservation_item' && c.assignment_fixed === false && (c.item_status === 'confirmed' || c.item_status === 'held');

/** Search window for neighbouring stays. Stays longer than this are still protected by the unique claim guard. */
const WINDOW_DAYS = 60;

/** Prefer the room whose neighbouring stays leave the smallest gaps, which keeps long stays sellable later. */
function bestFit(freeRooms: readonly string[], claims: readonly ClaimRow[], from: string, to: string): string {
  let best = freeRooms[0] as string;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const room of freeRooms) {
    const dates = claims.filter((c) => c.room_id === room).map((c) => c.stay_date);
    const before = Math.min(WINDOW_DAYS, ...dates.filter((d) => d < from).map((d) => diffDays(d, from) - 1));
    const after = Math.min(WINDOW_DAYS, ...dates.filter((d) => d >= to).map((d) => diffDays(to, d)));
    const score = before + after;
    if (score < bestScore) {
      best = room;
      bestScore = score;
    }
  }
  return best;
}

async function moveItemClaims(tx: Tx, ctx: Ctx, propertyId: string, itemId: string, fromRoom: string, toRoom: string): Promise<void> {
  await tx.execute(sql`UPDATE room_night_claims SET room_id = ${toRoom}::uuid
    WHERE tenant_id = ${ctx.tenantId}::uuid AND owner_type = 'reservation_item' AND owner_id = ${itemId}::uuid AND room_id = ${fromRoom}::uuid`);
  await tx.execute(sql`UPDATE assignment_segments SET room_id = ${toRoom}::uuid
    WHERE tenant_id = ${ctx.tenantId}::uuid AND item_id = ${itemId}::uuid AND room_id = ${fromRoom}::uuid AND ended_at IS NULL`);
  await tx.execute(sql`UPDATE reservation_items SET version = version + 1 WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${itemId}::uuid`);
  await audit(tx, ctx, {
    propertyId,
    action: 'inventory.reassign',
    entityType: 'reservation_item',
    entityId: itemId,
    summary: { fromRoom, toRoom },
    reason: 'Automatic reassignment of a flexible stay to protect a continuous room',
  });
}

/**
 * Tries to clear a room for a date range by moving flexible, not-checked-in stays to other rooms of the type.
 * Guest-promised and checked-in assignments are never moved. Returns false if any blocker cannot be placed.
 */
export async function clearRoom(tx: Tx, ctx: Ctx, propertyId: string, roomTypeId: string, roomId: string, from: string, to: string): Promise<boolean> {
  const windowFrom = addDays(from, -WINDOW_DAYS);
  const windowTo = addDays(to, WINDOW_DAYS);
  const rooms = await activeRooms(tx, ctx, roomTypeId);
  const claims = await claimsForType(tx, ctx, propertyId, roomTypeId, windowFrom, windowTo);
  return applyClear(tx, ctx, propertyId, roomTypeId, roomId, rooms, claims, from, to);
}

async function applyClear(
  tx: Tx,
  ctx: Ctx,
  propertyId: string,
  roomTypeId: string,
  roomId: string,
  rooms: readonly string[],
  claims: readonly ClaimRow[],
  from: string,
  to: string,
): Promise<boolean> {
  const blocking = claims.filter((c) => c.room_id === roomId && c.stay_date >= from && c.stay_date < to);
  if (!blocking.length) return true;
  if (!blocking.every(isFlexible)) return false;

  const occupied = new Map<string, Set<string>>(rooms.map((r) => [r, new Set<string>()]));
  for (const c of claims) occupied.get(c.room_id)?.add(c.stay_date);

  const owners = new Map(blocking.map((c) => [c.owner_id, c]));
  // The claims above were read without locks. A stay being checked in or promised right now is not movable, and one
  // somebody else holds locked is treated the same rather than waited for.
  const movable = rowsOf<{ id: string; status: string; assignment_fixed: boolean }>(
    await tx.execute(sql`SELECT id, status, assignment_fixed FROM reservation_items
      WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ANY(${arrayParam([...owners.keys()])}::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED`),
  );
  if (movable.length !== owners.size || movable.some((m) => m.assignment_fixed || (m.status !== 'confirmed' && m.status !== 'held'))) return false;

  const moves: Array<{ itemId: string; toRoom: string; nights: string[] }> = [];
  for (const claim of [...owners.values()].sort((a, b) => (b.check_out as string).localeCompare(a.check_out as string))) {
    const nights = eachNight(claim.check_in as string, claim.check_out as string);
    for (const n of nights) occupied.get(roomId)?.delete(n);
    const target = rooms.find((r) => r !== roomId && nights.every((n) => !occupied.get(r)?.has(n)));
    if (!target) return false;
    for (const n of nights) occupied.get(target)?.add(n);
    moves.push({ itemId: claim.owner_id, toRoom: target, nights });
  }
  await lockInventory(tx, ctx, propertyId, [roomTypeId], moves.flatMap((m) => m.nights));
  for (const m of moves) await moveItemClaims(tx, ctx, propertyId, m.itemId, roomId, m.toRoom);
  return true;
}

async function pickRoom(tx: Tx, ctx: Ctx, propertyId: string, roomTypeId: string, from: string, to: string, preferredRoomId?: string): Promise<string> {
  const rooms = await activeRooms(tx, ctx, roomTypeId);
  if (!rooms.length) throw conflict('inventory_conflict', 'This room type has no active rooms.');
  const claims = await claimsForType(tx, ctx, propertyId, roomTypeId, addDays(from, -WINDOW_DAYS), addDays(to, WINDOW_DAYS));

  if (preferredRoomId) {
    if (!rooms.includes(preferredRoomId)) throw invalid('invalid_room', 'That room is not an active room of this type');
    if (await applyClear(tx, ctx, propertyId, roomTypeId, preferredRoomId, rooms, claims, from, to)) return preferredRoomId;
    throw conflict('inventory_conflict', 'That room is not available for these dates.');
  }

  const taken = new Set(claims.filter((c) => c.stay_date >= from && c.stay_date < to).map((c) => c.room_id));
  const free = rooms.filter((r) => !taken.has(r));
  if (free.length) return bestFit(free, claims, from, to);

  // Per-night counts are not enough to promise a continuous room, so sell only if a safe reassignment exists.
  const nights = eachNight(from, to);
  const perNightFull = nights.some((n) => new Set(claims.filter((c) => c.stay_date === n).map((c) => c.room_id)).size >= rooms.length);
  if (!perNightFull) {
    for (const room of rooms) {
      if (await applyClear(tx, ctx, propertyId, roomTypeId, room, rooms, claims, from, to)) return room;
    }
  }
  throw conflict('inventory_conflict', 'No single room is available for the whole stay.', { perNightFull });
}

export interface AllocationRequest {
  propertyId: string;
  product: ProductInfo;
  from: string;
  to: string;
  owner: OwnerRef;
  preferredRoomId?: string;
}

/** The single allocation path for front desk, website, groups and integrations. Returns the rooms claimed. */
export async function allocate(tx: Tx, ctx: Ctx, req: AllocationRequest): Promise<string[]> {
  const nights = eachNight(req.from, req.to);
  const { product } = req;
  await lockInventory(tx, ctx, req.propertyId, product.roomTypeIds, nights);
  await sweepExpiredHolds(tx, ctx, req.propertyId, product.roomTypeIds, req.from, req.to);

  let roomIds: string[];
  if (product.kind === 'room_type') {
    roomIds = [await pickRoom(tx, ctx, req.propertyId, product.roomTypeId as string, req.from, req.to, req.preferredRoomId)];
  } else {
    if (!product.requiredRoomIds.length) throw invalid('invalid_linked_product', 'This product has no rooms');
    const blocked = rowsOf<{ room_id: string }>(
      await tx.execute(sql`SELECT DISTINCT room_id FROM room_night_claims
        WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${req.propertyId}::uuid
          AND room_id = ANY(${arrayParam(product.requiredRoomIds)}::uuid[])
          AND stay_date >= ${req.from}::date AND stay_date < ${req.to}::date`),
    );
    if (blocked.length) throw conflict('inventory_conflict', `${product.name} is not available: a required room is occupied or blocked.`, { roomIds: blocked.map((b) => b.room_id) });
    roomIds = product.requiredRoomIds;
  }

  await insertClaims(tx, ctx, req.propertyId, roomIds, nights, req.owner);
  await refreshInventoryDays(tx, ctx, req.propertyId, product.roomTypeIds, nights);
  return roomIds;
}

/** Transfers an owner's claims in place, so a held room is never counted twice. */
export async function transferClaims(tx: Tx, ctx: Ctx, propertyId: string, from: OwnerRef, to: OwnerRef): Promise<string[]> {
  const moved = rowsOf<{ room_id: string; stay_date: string; room_type_id: string }>(
    await tx.execute(sql`
      UPDATE room_night_claims c SET owner_type = ${to.type}, owner_id = ${to.id}::uuid
      FROM rooms r
      WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.owner_type = ${from.type} AND c.owner_id = ${from.id}::uuid
        AND r.tenant_id = c.tenant_id AND r.id = c.room_id
      RETURNING c.room_id, c.stay_date, r.room_type_id`),
  );
  await refreshInventoryDays(tx, ctx, propertyId, moved.map((m) => m.room_type_id), moved.map((m) => m.stay_date));
  return [...new Set(moved.map((m) => m.room_id))];
}
