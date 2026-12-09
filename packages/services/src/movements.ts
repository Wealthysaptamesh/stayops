import type { Tx } from '@stayops/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { rowsOf } from './support';

/**
 * Arrivals and departures for one business date, read one way for Today and Day close, so the two never disagree.
 * An arrival or departure from an earlier date that is still unresolved is included and marked overdue.
 */
export interface Movement {
  reservationId: string;
  code: string;
  guestName: string;
  /** The reservation's status, as staff see it. */
  status: string;
  /** The stay's own status: `confirmed` not yet arrived, `checked_in` in house. Decides what is unresolved. */
  itemStatus: string;
  source: string;
  version: number;
  checkIn: string;
  checkOut: string;
  rooms: string[];
  roomConditions: string[];
  folioId: string | null;
  balanceMinor: number;
  /** Days past the arrival or departure date; 0 when due on the business date. */
  daysOverdue: number;
}

export interface Movements {
  /** Due to arrive on the business date, plus earlier arrivals still not checked in. */
  arrivals: Movement[];
  /** Due to leave on the business date, plus earlier departures still in house. */
  departures: Movement[];
}

/** A folio's balance: charges less payments, plus completed refunds. Expects the folio aliased as `f`. */
export const FOLIO_BALANCE = sql.raw(`(
  COALESCE((SELECT SUM(c.gross_minor) FROM folio_charges c WHERE c.tenant_id = f.tenant_id AND c.folio_id = f.id), 0)
  - COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.tenant_id = f.tenant_id AND p.folio_id = f.id), 0)
  + COALESCE((SELECT SUM(x.amount_minor) FROM refunds x JOIN payments p2 ON p2.tenant_id = x.tenant_id AND p2.id = x.payment_id
              WHERE x.tenant_id = f.tenant_id AND p2.folio_id = f.id AND x.status = 'completed'), 0)
)`);

export async function movementsForDate(tx: Tx, ctx: Ctx, propertyId: string, businessDate: string): Promise<Movements> {
  const d = businessDate;
  const rows = rowsOf<{ id: string; code: string; status: string; item_status: string; source: string; version: number; guest: string; check_in: string; check_out: string; rooms: string[] | null; conditions: string[] | null; folio_id: string | null; balance: number }>(
    await tx.execute(sql`
      SELECT r.id, r.code, r.status, i.status AS item_status, r.source, r.version, g.full_name AS guest, i.check_in, i.check_out,
        (SELECT array_agg(DISTINCT rm.number) FROM assignment_segments s JOIN rooms rm ON rm.tenant_id = s.tenant_id AND rm.id = s.room_id WHERE s.tenant_id = r.tenant_id AND s.item_id = i.id AND s.ended_at IS NULL) AS rooms,
        (SELECT array_agg(rm.condition) FROM assignment_segments s JOIN rooms rm ON rm.tenant_id = s.tenant_id AND rm.id = s.room_id WHERE s.tenant_id = r.tenant_id AND s.item_id = i.id AND s.ended_at IS NULL) AS conditions,
        f.id AS folio_id, COALESCE(${FOLIO_BALANCE}, 0) AS balance
      FROM reservations r
      JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      JOIN reservation_items i ON i.tenant_id = r.tenant_id AND i.reservation_id = r.id
      LEFT JOIN folios f ON f.tenant_id = r.tenant_id AND f.reservation_id = r.id
      WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.property_id = ${propertyId}::uuid
        AND (
          ((i.check_in = ${d}::date OR i.check_out = ${d}::date) AND r.status IN ('confirmed', 'checked_in', 'checked_out', 'held'))
          OR (i.check_in < ${d}::date AND i.status = 'confirmed')
          OR (i.check_out < ${d}::date AND i.status = 'checked_in')
        )
      ORDER BY g.full_name`),
  );
  const days = (from: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  const movement = (m: (typeof rows)[number], due: string): Movement => ({
    reservationId: m.id,
    code: m.code,
    guestName: m.guest,
    status: m.status,
    itemStatus: m.item_status,
    source: m.source,
    version: m.version,
    checkIn: String(m.check_in).slice(0, 10),
    checkOut: String(m.check_out).slice(0, 10),
    rooms: m.rooms ?? [],
    roomConditions: m.conditions ?? [],
    folioId: m.folio_id,
    balanceMinor: Number(m.balance),
    daysOverdue: Math.max(0, days(due)),
  });
  const arrivals: Movement[] = [];
  const departures: Movement[] = [];
  for (const m of rows) {
    const checkIn = String(m.check_in).slice(0, 10);
    const checkOut = String(m.check_out).slice(0, 10);
    if (checkIn === d || (checkIn < d && m.item_status === 'confirmed')) arrivals.push(movement(m, checkIn));
    if (checkOut === d || (checkOut < d && m.item_status === 'checked_in')) departures.push(movement(m, checkOut));
  }
  return { arrivals, departures };
}

/** Something owed to the hotel that is past its date: a guest still in house after departure, or money unpaid after it. */
export interface OverdueItem {
  reservationId: string;
  code: string;
  guestName: string;
  daysOverdue: number;
  /** What the guest still owes, in minor units. */
  amountMinor: number;
}

export interface Overdue {
  /** In house past the departure date. */
  departures: OverdueItem[];
  /** Checked out with the guest's own folio still owing. Company, agent and OTA receivables are not included. */
  unpaid: OverdueItem[];
}

/** Read one way for Today and Day close, so what blocks the close is exactly what Today shows. */
export async function overdueForDate(tx: Tx, ctx: Ctx, propertyId: string, businessDate: string): Promise<Overdue> {
  const { departures } = await movementsForDate(tx, ctx, propertyId, businessDate);
  const seen = new Set<string>();
  const overdueDepartures: OverdueItem[] = [];
  for (const m of departures) {
    if (m.itemStatus !== 'checked_in' || m.daysOverdue === 0 || seen.has(m.reservationId)) continue;
    seen.add(m.reservationId);
    overdueDepartures.push({ reservationId: m.reservationId, code: m.code, guestName: m.guestName, daysOverdue: m.daysOverdue, amountMinor: Math.max(0, m.balanceMinor) });
  }
  const unpaid = rowsOf<{ id: string; code: string; guest: string; departed: string; balance: number }>(
    await tx.execute(sql`
      SELECT r.id, r.code, g.full_name AS guest, ${FOLIO_BALANCE} AS balance,
        (SELECT max(COALESCE(i.actual_departure, i.check_out)) FROM reservation_items i WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id) AS departed
      FROM folios f
      JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
      JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      WHERE f.tenant_id = ${ctx.tenantId}::uuid AND f.property_id = ${propertyId}::uuid AND f.payer_type = 'guest'
        AND r.status = 'checked_out' AND ${FOLIO_BALANCE} > 0
        -- An opening balance imported from an earlier system has no stay, so it is not a guest who just left.
        AND EXISTS (SELECT 1 FROM reservation_items i WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id)
      ORDER BY ${FOLIO_BALANCE} DESC`),
  );
  const days = (from: string) => Math.max(0, Math.round((Date.parse(`${businessDate}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
  return {
    departures: overdueDepartures,
    unpaid: unpaid.map((u) => ({ reservationId: u.id, code: u.code, guestName: u.guest, daysOverdue: days(String(u.departed).slice(0, 10)), amountMinor: Number(u.balance) })),
  };
}
