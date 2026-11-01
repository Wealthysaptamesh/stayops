import { withTenant } from '@stayops/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { rowsOf } from '../support';

export interface RoomTypeDay {
  roomTypeId: string;
  code: string;
  name: string;
  stayDate: string;
  capacity: number;
  outOfOrder: number;
  committed: number;
  holds: number;
  available: number;
}

/** Live counts per room type and date. Expired holds are ignored even before a sweep frees their claims. */
export async function getRoomTypeAvailability(ctx: Ctx, propertyId: string, from: string, to: string): Promise<RoomTypeDay[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ room_type_id: string; code: string; name: string; stay_date: string; capacity: number; ooo: number; committed: number; holds: number }>(
      await tx.execute(sql`
        SELECT rt.id AS room_type_id, rt.code, rt.name, d::date AS stay_date,
          (SELECT count(*) FROM rooms x WHERE x.tenant_id = rt.tenant_id AND x.room_type_id = rt.id AND x.active) AS capacity,
          count(c.id) FILTER (WHERE c.owner_type = 'maintenance') AS ooo,
          count(c.id) FILTER (WHERE c.owner_type IN ('reservation_item', 'group_block')) AS committed,
          count(c.id) FILTER (WHERE c.owner_type = 'hold' AND h.status = 'active' AND h.expires_at > ${ctx.clock.now()}) AS holds
        FROM room_types rt
        CROSS JOIN generate_series(${from}::date, (${to}::date - 1)::date, interval '1 day') AS d
        LEFT JOIN rooms r ON r.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND r.active
        LEFT JOIN room_night_claims c ON c.tenant_id = r.tenant_id AND c.room_id = r.id AND c.stay_date = d::date
        LEFT JOIN inventory_holds h ON c.owner_type = 'hold' AND h.tenant_id = c.tenant_id AND h.id = c.owner_id
        WHERE rt.tenant_id = ${ctx.tenantId}::uuid AND rt.property_id = ${propertyId}::uuid
        GROUP BY rt.id, rt.code, rt.name, rt.tenant_id, rt.sort_order, d
        ORDER BY rt.sort_order, rt.code, d`),
    );
    return rows.map((r) => ({
      roomTypeId: r.room_type_id,
      code: r.code,
      name: r.name,
      stayDate: String(r.stay_date).slice(0, 10),
      capacity: r.capacity,
      outOfOrder: r.ooo,
      committed: r.committed,
      holds: r.holds,
      available: r.capacity - r.ooo - r.committed - r.holds,
    }));
  });
}

export type BlockReason = 'reservation' | 'hold' | 'maintenance' | 'group';

export interface ProductAvailability {
  productId: string;
  code: string;
  name: string;
  kind: string;
  sellable: boolean;
  unitsAvailable: number;
  blockedBy: BlockReason[];
  /** Exactly which rooms are in the way, so a person can see why and what would free it. */
  blockers: Array<{ roomNumber: string; reason: BlockReason }>;
  /** Closed by an Entire Property Only period, whatever its rooms are doing. */
  entireOnly: boolean;
}

const REASON: Record<string, BlockReason> = { reservation_item: 'reservation', hold: 'hold', maintenance: 'maintenance', group_block: 'group' };

/**
 * Availability is the intersection of required physical rooms across all stay dates.
 * A pooled room-type product is sellable when one room is free for the whole stay; linked products share the same claims.
 */
export async function getProductAvailability(ctx: Ctx, propertyId: string, from: string, to: string): Promise<ProductAvailability[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const products = rowsOf<{ id: string; code: string; name: string; kind: string; room_type_id: string | null }>(
      await tx.execute(sql`SELECT id, code, name, kind, room_type_id FROM sellable_products
        WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND active ORDER BY kind DESC, code`),
    );
    const resources = rowsOf<{ product_id: string; room_id: string }>(
      await tx.execute(sql`SELECT product_id, room_id FROM product_resources WHERE tenant_id = ${ctx.tenantId}::uuid`),
    );
    const rooms = rowsOf<{ id: string; room_type_id: string; number: string }>(
      await tx.execute(sql`SELECT id, room_type_id, number FROM rooms WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND active ORDER BY number`),
    );
    const restrictions = rowsOf<{ whole_product_id: string }>(
      await tx.execute(sql`SELECT whole_product_id FROM sales_restrictions WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND active AND from_date < ${to}::date AND to_date > ${from}::date`),
    );
    const claims = rowsOf<{ room_id: string; owner_type: string }>(
      await tx.execute(sql`
        SELECT DISTINCT c.room_id, c.owner_type FROM room_night_claims c
        LEFT JOIN inventory_holds h ON c.owner_type = 'hold' AND h.tenant_id = c.tenant_id AND h.id = c.owner_id
        WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid
          AND c.stay_date >= ${from}::date AND c.stay_date < ${to}::date
          AND (c.owner_type <> 'hold' OR (h.status = 'active' AND h.expires_at > ${ctx.clock.now()}))`),
    );
    const byRoom = new Map<string, Set<BlockReason>>();
    for (const c of claims) {
      const set = byRoom.get(c.room_id) ?? new Set<BlockReason>();
      set.add(REASON[c.owner_type] as BlockReason);
      byRoom.set(c.room_id, set);
    }
    return products.map((p) => {
      const required =
        p.kind === 'room_type'
          ? rooms.filter((r) => r.room_type_id === p.room_type_id).map((r) => r.id)
          : resources.filter((r) => r.product_id === p.id).map((r) => r.room_id);
      const reasons = new Set<BlockReason>();
      for (const room of required) byRoom.get(room)?.forEach((reason) => reasons.add(reason));
      const free = required.filter((room) => !byRoom.has(room)).length;
      const entireOnly = restrictions.some((s) => s.whole_product_id !== p.id && resources.some((r) => r.product_id === s.whole_product_id && required.includes(r.room_id)));
      const sellable = !entireOnly && (p.kind === 'room_type' ? free > 0 : required.length > 0 && free === required.length);
      return {
        productId: p.id,
        code: p.code,
        name: p.name,
        kind: p.kind,
        sellable,
        unitsAvailable: entireOnly ? 0 : p.kind === 'room_type' ? free : sellable ? 1 : 0,
        blockedBy: [...reasons].sort(),
        blockers: required.flatMap((room) => [...(byRoom.get(room) ?? [])].map((reason) => ({ roomNumber: rooms.find((r) => r.id === room)?.number ?? '', reason }))),
        entireOnly,
      };
    });
  });
}

/** Compares projections and claims against owners. An empty result means inventory is consistent. */
export async function reconcileInventory(ctx: Ctx, propertyId: string): Promise<string[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const problems: string[] = [];
    const drift = rowsOf<{ room_type_id: string; stay_date: string }>(
      await tx.execute(sql`
        SELECT d.room_type_id, d.stay_date FROM inventory_days d
        LEFT JOIN LATERAL (
          SELECT count(c.id) FILTER (WHERE c.owner_type = 'maintenance') AS ooo,
                 count(c.id) FILTER (WHERE c.owner_type IN ('reservation_item', 'group_block')) AS committed,
                 count(c.id) FILTER (WHERE c.owner_type = 'hold') AS holds
          FROM rooms r LEFT JOIN room_night_claims c ON c.tenant_id = r.tenant_id AND c.room_id = r.id AND c.stay_date = d.stay_date
          WHERE r.tenant_id = d.tenant_id AND r.room_type_id = d.room_type_id
        ) x ON true
        WHERE d.tenant_id = ${ctx.tenantId}::uuid AND d.property_id = ${propertyId}::uuid
          AND (d.out_of_order <> x.ooo OR d.committed <> x.committed OR d.holds <> x.holds)`),
    );
    for (const d of drift) problems.push(`projection drift: type ${d.room_type_id} on ${String(d.stay_date).slice(0, 10)}`);

    const orphans = rowsOf<{ id: string; owner_type: string }>(
      await tx.execute(sql`
        SELECT c.id, c.owner_type FROM room_night_claims c
        LEFT JOIN reservation_items i ON c.owner_type = 'reservation_item' AND i.tenant_id = c.tenant_id AND i.id = c.owner_id
        LEFT JOIN inventory_holds h ON c.owner_type = 'hold' AND h.tenant_id = c.tenant_id AND h.id = c.owner_id
        LEFT JOIN maintenance_blocks m ON c.owner_type = 'maintenance' AND m.tenant_id = c.tenant_id AND m.id = c.owner_id
        LEFT JOIN group_blocks gb ON c.owner_type = 'group_block' AND gb.tenant_id = c.tenant_id AND gb.id = c.owner_id
        WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid AND (
          (c.owner_type = 'reservation_item' AND (i.id IS NULL OR i.status IN ('cancelled', 'no_show'))) OR
          (c.owner_type = 'hold' AND (h.id IS NULL OR h.status <> 'active')) OR
          (c.owner_type = 'maintenance' AND (m.id IS NULL OR m.status <> 'active')) OR
          (c.owner_type = 'group_block' AND (gb.id IS NULL OR gb.status <> 'open')))`),
    );
    for (const o of orphans) problems.push(`orphan ${o.owner_type} claim ${o.id}`);

    const unsecured = rowsOf<{ id: string; rooms: number; nights: number; claims: number }>(
      await tx.execute(sql`
        SELECT i.id, count(DISTINCT c.room_id) AS rooms, (i.check_out - i.check_in) AS nights, count(c.id) AS claims
        FROM reservation_items i
        JOIN reservations res ON res.tenant_id = i.tenant_id AND res.id = i.reservation_id
        LEFT JOIN room_night_claims c ON c.tenant_id = i.tenant_id AND c.owner_type = 'reservation_item' AND c.owner_id = i.id
        WHERE i.tenant_id = ${ctx.tenantId}::uuid AND i.property_id = ${propertyId}::uuid
          AND i.status IN ('held', 'confirmed') AND res.allocation_status = 'allocated'
        GROUP BY i.id, i.check_in, i.check_out
        HAVING count(c.id) <> count(DISTINCT c.room_id) * (i.check_out - i.check_in) OR count(c.id) = 0`),
    );
    for (const u of unsecured) problems.push(`stay ${u.id} has ${u.claims} claims across ${u.rooms} rooms for ${u.nights} nights`);
    return problems;
  });
}
