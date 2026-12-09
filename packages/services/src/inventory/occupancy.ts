import type { Tx } from '@stayops/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { rowsOf } from '../support';

/**
 * Rooms per room type and night, counted one way for every screen and every channel. Today, the Calendar and the
 * availability sent to channels all read this, so the number a hotel sees is the number an OTA is offered.
 */
export interface OccupancyCell {
  roomTypeId: string;
  stayDate: string;
  /** Active rooms of the type. */
  capacity: number;
  /** Blocked for maintenance. */
  outOfOrder: number;
  /** Claimed by reservations and group blocks. */
  committed: number;
  /** Claimed by holds that have not expired. */
  holds: number;
  /**
   * Rooms still occupied by a guest past their departure date. Such a guest holds no claim for the night, but the room
   * cannot be sold. Counted only up to the business date, since a future overstay is unknown.
   */
  overstays: number;
  /** capacity − out of order − committed − holds − overstays, never below zero. */
  available: number;
}

export async function roomTypeOccupancyTx(tx: Tx, ctx: Ctx, input: { propertyId: string; from: string; to: string; businessDate: string; roomTypeIds?: string[] }): Promise<OccupancyCell[]> {
  const now = ctx.clock.now();
  const onlyTypes = input.roomTypeIds ? sql`AND rt.id = ANY(${sql.param(input.roomTypeIds)}::uuid[])` : sql``;
  const rows = rowsOf<{ room_type_id: string; stay_date: string; capacity: number; ooo: number; committed: number; holds: number; overstays: number }>(
    await tx.execute(sql`
      SELECT rt.id AS room_type_id, d::date AS stay_date,
        (SELECT count(*) FROM rooms x WHERE x.tenant_id = rt.tenant_id AND x.room_type_id = rt.id AND x.active) AS capacity,
        (SELECT count(*) FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
          WHERE c.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND c.stay_date = d::date AND c.owner_type = 'maintenance') AS ooo,
        (SELECT count(*) FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
          WHERE c.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND c.stay_date = d::date AND c.owner_type IN ('reservation_item', 'group_block')) AS committed,
        (SELECT count(*) FROM room_night_claims c JOIN rooms r ON r.tenant_id = c.tenant_id AND r.id = c.room_id
          JOIN inventory_holds h ON h.tenant_id = c.tenant_id AND h.id = c.owner_id
          WHERE c.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND c.stay_date = d::date AND c.owner_type = 'hold'
            AND h.status = 'active' AND h.expires_at > ${now}) AS holds,
        (SELECT count(DISTINCT s.room_id) FROM assignment_segments s
          JOIN reservation_items i ON i.tenant_id = s.tenant_id AND i.id = s.item_id
          JOIN rooms r ON r.tenant_id = s.tenant_id AND r.id = s.room_id
          WHERE s.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND s.ended_at IS NULL AND i.status = 'checked_in'
            AND i.check_out <= d::date AND d::date <= ${input.businessDate}::date
            AND NOT EXISTS (SELECT 1 FROM room_night_claims c WHERE c.tenant_id = s.tenant_id AND c.room_id = s.room_id AND c.stay_date = d::date)) AS overstays
      FROM room_types rt
      CROSS JOIN generate_series(${input.from}::date, (${input.to}::date - 1)::date, interval '1 day') AS d
      WHERE rt.tenant_id = ${ctx.tenantId}::uuid AND rt.property_id = ${input.propertyId}::uuid ${onlyTypes}
      ORDER BY rt.sort_order, rt.code, d`),
  );
  return rows.map((r) => {
    const capacity = Number(r.capacity);
    const outOfOrder = Number(r.ooo);
    const committed = Number(r.committed);
    const holds = Number(r.holds);
    const overstays = Number(r.overstays);
    return { roomTypeId: r.room_type_id, stayDate: String(r.stay_date).slice(0, 10), capacity, outOfOrder, committed, holds, overstays, available: Math.max(0, capacity - outOfOrder - committed - holds - overstays) };
  });
}
