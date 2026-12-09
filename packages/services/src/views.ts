import { schema, withTenant } from '@stayops/db';
import { addDays, diffDays, formatMoney, type RoomCondition } from '@stayops/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { invalid, notFound } from './errors';
import { bookedReservations, describeException, getConnectionHealth, type ConnectionHealth } from './distribution';
import { roomTypeOccupancyTx } from './inventory/occupancy';
import { waiverSummaryTx, WAIVER_STREAK_ALERT, type WaiverSummary } from './day-close';
import { FOLIO_BALANCE, movementsForDate, overdueForDate, type Movement } from './movements';
import { loadProperty } from './property';
import { rowsOf } from './support';

export const eqCode = (code: string) => eq(schema.reservations.code, code);

export type AttentionSeverity = 'critical' | 'urgent' | 'warning' | 'info';

export interface AttentionItem {
  kind: string;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  href: string;
}

export interface MovementRow {
  reservationId: string;
  code: string;
  guestName: string;
  status: string;
  source: string;
  version: number;
  rooms: string[];
  roomReady: boolean;
  balanceMinor: number;
  folioId: string | null;
  /** Days past the arrival or departure date; 0 when due on the business date. */
  daysOverdue: number;
}

export interface TodayView {
  businessDate: string;
  property: { id: string; name: string; timezone: string; currency: string };
  rooms: { total: number; outOfOrder: number; occupied: number; sold: number; available: number; readiness: Record<RoomCondition, number> };
  arrivals: MovementRow[];
  departures: MovementRow[];
  inHouse: number;
  collectionsDueMinor: number;
  attention: AttentionItem[];
  connections: ConnectionHealth[];
  lastClosedDate: string | null;
  /** Checks waived at day close: in the last 30 days, and closed days in a row with a waiver. */
  waivedChecks: WaiverSummary;
}

const SEVERITY_ORDER: Record<AttentionSeverity, number> = { critical: 0, urgent: 1, warning: 2, info: 3 };

/** A folio's balance is computed from posted records every time. It is never stored. */
const BALANCE = FOLIO_BALANCE;

export async function getToday(ctx: Ctx, propertyId: string): Promise<TodayView> {
  const connections = await getConnectionHealth(ctx, propertyId);
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const property = await loadProperty(tx, ctx, propertyId);
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
    if (!state) throw notFound('Property');
    const d = state.businessDate;
    const tid = ctx.tenantId;
    const now = ctx.clock.now();

    const [counts] = rowsOf<{ total: number; ooo: number; occupied: number; sold: number; dirty: number; cleaning: number; clean: number; ready: number }>(
      await tx.execute(sql`SELECT
        (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND active) AS total,
        (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND active AND condition = 'dirty') AS dirty,
        (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND active AND condition = 'cleaning') AS cleaning,
        (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND active AND condition = 'clean') AS clean,
        (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND active AND condition = 'ready') AS ready,
        (SELECT count(*) FROM room_night_claims WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND stay_date = ${d}::date AND owner_type = 'maintenance') AS ooo,
        (SELECT count(DISTINCT s.room_id) FROM assignment_segments s JOIN reservation_items i ON i.tenant_id = s.tenant_id AND i.id = s.item_id
          WHERE s.tenant_id = ${tid}::uuid AND s.property_id = ${propertyId}::uuid AND s.ended_at IS NULL AND i.status = 'checked_in') AS occupied,
        (SELECT count(*) FROM room_night_claims c LEFT JOIN inventory_holds h ON c.owner_type = 'hold' AND h.tenant_id = c.tenant_id AND h.id = c.owner_id
          WHERE c.tenant_id = ${tid}::uuid AND c.property_id = ${propertyId}::uuid AND c.stay_date = ${d}::date AND c.owner_type <> 'maintenance'
            AND (c.owner_type <> 'hold' OR (h.status = 'active' AND h.expires_at > ${now}))) AS sold`),
    );

    // Rooms left tonight come from the same count as the Calendar and channel availability, overstays included.
    const tonight = await roomTypeOccupancyTx(tx, ctx, { propertyId, from: d, to: addDays(d, 1), businessDate: d });
    // The same arrivals and departures Day close checks, overdue ones from earlier dates included.
    const movements = await movementsForDate(tx, ctx, propertyId, d);
    const row = (m: Movement): MovementRow => ({
      reservationId: m.reservationId,
      code: m.code,
      guestName: m.guestName,
      status: m.status,
      source: m.source,
      version: m.version,
      rooms: m.rooms,
      roomReady: m.roomConditions.length > 0 && m.roomConditions.every((c) => c === 'ready'),
      balanceMinor: m.balanceMinor,
      folioId: m.folioId,
      daysOverdue: m.daysOverdue,
    });
    const arrivals = movements.arrivals.map(row);
    const departures = movements.departures.map(row);

    const balances = rowsOf<{ id: string; code: string; guest: string; balance: number; status: string; payer_type: string }>(
      await tx.execute(sql`
        SELECT r.id, r.code, g.full_name AS guest, r.status, f.payer_type, ${BALANCE} AS balance
        FROM folios f JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE f.tenant_id = ${tid}::uuid AND f.property_id = ${propertyId}::uuid AND ${BALANCE} > 0
        ORDER BY ${BALANCE} DESC LIMIT 200`),
    );
    const collectionsDueMinor = balances.reduce((s, b) => s + b.balance, 0);

    const attention: AttentionItem[] = [];
    const exceptions = await tx
      .select({ e: schema.allocationExceptions, code: schema.reservations.code, status: schema.reservations.status })
      .from(schema.allocationExceptions)
      .leftJoin(schema.reservations, eq(schema.reservations.id, schema.allocationExceptions.reservationId))
      .where(and(eq(schema.allocationExceptions.propertyId, propertyId), eq(schema.allocationExceptions.status, 'open')));
    const stays = await bookedReservations(tx, exceptions.map(({ e }) => e));
    for (const { e, code, status } of exceptions) {
      // Read exactly as the exceptions page reads it. An extra payment from a guest still booked is a refund to finish.
      const stay = stays.get((e.detail as { bookedReservationId?: string }).bookedReservationId ?? '') ?? null;
      const summary = describeException(e, { code, status }, stay);
      attention.push({
        kind: 'allocation_exception',
        severity: summary.case === 'extra_payment' && stay?.live ? 'urgent' : 'critical',
        title: summary.title,
        detail: summary.now,
        href: e.reservationId ? `/reservations/${e.reservationId}` : '/operations/exceptions',
      });
    }
    for (const a of arrivals) {
      if (a.status === 'confirmed' && a.rooms.length && !a.roomReady) {
        attention.push({ kind: 'room_not_ready_for_arrival', severity: 'urgent', title: `Room ${a.rooms.join(', ')} is not ready`, detail: `${a.guestName} arrives today`, href: `/reservations/${a.reservationId}` });
      }
    }
    // The same overdue items Day close blocks on, with how late they are and what is owed.
    const overdue = await overdueForDate(tx, ctx, propertyId, d);
    const late = (n: number) => (n === 1 ? '1 day overdue' : `${n} days overdue`);
    const owed = (minor: number) => (minor > 0 ? ` · ${formatMoney(minor, property.currency)} due` : '');
    const INDIVIDUAL_OVERDUE = 3;
    for (const o of overdue.departures.slice(0, INDIVIDUAL_OVERDUE)) {
      attention.push({ kind: 'overdue_departure', severity: 'urgent', title: `${o.guestName} is past their departure date`, detail: `${late(o.daysOverdue)}${owed(o.amountMinor)} · Reservation ${o.code}`, href: `/reservations/${o.reservationId}` });
    }
    if (overdue.departures.length > INDIVIDUAL_OVERDUE) {
      const more = overdue.departures.length - INDIVIDUAL_OVERDUE;
      attention.push({ kind: 'overdue_summary', severity: 'urgent', title: `${more} more guest${more === 1 ? ' is' : 's are'} past their departure date`, detail: 'Check them out or extend their stays', href: '/reservations?status=checked_in' });
    }
    for (const u of overdue.unpaid.slice(0, INDIVIDUAL_OVERDUE)) {
      attention.push({ kind: 'unpaid_after_departure', severity: 'urgent', title: `${u.guestName} left owing ${formatMoney(u.amountMinor, property.currency)}`, detail: `${u.daysOverdue === 0 ? 'Left today' : `${late(u.daysOverdue)} since departure`} · Reservation ${u.code}`, href: `/reservations/${u.reservationId}` });
    }
    if (overdue.unpaid.length > INDIVIDUAL_OVERDUE) {
      const more = overdue.unpaid.length - INDIVIDUAL_OVERDUE;
      const total = overdue.unpaid.slice(INDIVIDUAL_OVERDUE).reduce((n, u) => n + u.amountMinor, 0);
      attention.push({ kind: 'unpaid_summary', severity: 'urgent', title: `${more} more guest${more === 1 ? '' : 's'} left with ${formatMoney(total, property.currency)} unpaid`, detail: 'Collect it or record why it stays open', href: '/finance/balances' });
    }

    const failedPublications = connections.reduce((s, c) => s + c.failed + c.unknown, 0);
    if (failedPublications) {
      attention.push({ kind: 'channel_update_failed', severity: 'warning', title: `${failedPublications} channel update${failedPublications === 1 ? '' : 's'} not confirmed`, detail: 'Availability or prices may be out of date on that channel', href: '/settings/channels' });
    }
    const variance = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*) AS n FROM cash_shifts WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'closed' AND variance_minor <> 0`));
    if ((variance[0]?.n ?? 0) > 0) attention.push({ kind: 'shift_variance', severity: 'warning', title: 'Cash shift variance needs review', detail: `${variance[0]?.n} closed shift${variance[0]?.n === 1 ? '' : 's'}`, href: '/finance/cash-desk' });

    // The largest few are worth a line each. The rest are one line, so money never drowns out rooms and exceptions.
    const owing = balances.filter((b) => b.status === 'checked_in' || b.payer_type !== 'guest');
    const INDIVIDUAL_BALANCES = 3;
    for (const b of owing.slice(0, INDIVIDUAL_BALANCES)) {
      attention.push({ kind: 'balance_due', severity: 'info', title: `${b.guest} owes a balance`, detail: `Reservation ${b.code}`, href: `/reservations/${b.id}` });
    }
    const others = owing.length - INDIVIDUAL_BALANCES;
    if (others > 0) {
      attention.push({ kind: 'balances_summary', severity: 'info', title: `${others} more balance${others === 1 ? '' : 's'} to collect`, detail: 'Guests, companies and channels', href: '/finance/balances' });
    }
    const waivedChecks = await waiverSummaryTx(tx, ctx, propertyId);
    if (waivedChecks.consecutiveDays >= WAIVER_STREAK_ALERT) {
      attention.push({ kind: 'waiver_streak', severity: 'critical', title: `Day close checks waived ${waivedChecks.consecutiveDays} days in a row`, detail: 'Waived checks are problems carried forward. Review them at Day close.', href: '/finance/day-close' });
    } else if (waivedChecks.last30Days > 0) {
      attention.push({ kind: 'waived_checks', severity: 'info', title: `${waivedChecks.last30Days} day close ${waivedChecks.last30Days === 1 ? 'check' : 'checks'} waived in the last 30 days`, detail: 'Each was closed past with a recorded reason.', href: '/finance/day-close' });
    }
    attention.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

    const c = counts as NonNullable<typeof counts>;
    return {
      waivedChecks,
      businessDate: d,
      property: { id: property.id, name: property.name, timezone: property.timezone, currency: property.currency },
      rooms: { total: c.total, outOfOrder: c.ooo, occupied: c.occupied, sold: c.sold, available: tonight.reduce((n, cell) => n + cell.available, 0), readiness: { dirty: c.dirty, cleaning: c.cleaning, clean: c.clean, ready: c.ready } },
      arrivals,
      departures,
      inHouse: c.occupied,
      collectionsDueMinor,
      attention,
      connections,
      lastClosedDate: state.lastClosedDate,
    };
  });
}

export interface CalendarBar {
  id: string;
  kind: 'reservation' | 'hold' | 'maintenance' | 'group';
  roomId: string;
  from: string;
  to: string;
  label: string;
  reservationId?: string;
  itemId?: string;
  code?: string;
  source?: string;
  status?: string;
  version?: number;
  itemVersion?: number;
  assignmentFixed?: boolean;
  expiresAt?: string;
}

export interface CalendarView {
  from: string;
  to: string;
  businessDate: string;
  dates: string[];
  roomTypes: Array<{ id: string; code: string; name: string; rooms: Array<{ id: string; number: string; condition: RoomCondition; floor: string }> }>;
  bars: CalendarBar[];
  days: Record<string, Record<string, { capacity: number; outOfOrder: number; committed: number; holds: number; available: number }>>;
  rates: Record<string, Record<string, number>>;
  ratePlan: { id: string; name: string } | null;
  unallocated: Array<{ reservationId: string; code: string; guestName: string; checkIn: string; checkOut: string; roomTypeId: string | null }>;
  connections: ConnectionHealth[];
}

const MAX_CALENDAR_DAYS = 62;

export async function getCalendar(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<CalendarView> {
  const days = diffDays(input.from, input.to);
  if (days <= 0) throw invalid('invalid_dates', 'The end date must be after the start date');
  if (days > MAX_CALENDAR_DAYS) throw invalid('range_too_large', `Choose at most ${MAX_CALENDAR_DAYS} days`);
  const connections = await getConnectionHealth(ctx, input.propertyId);
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await loadProperty(tx, ctx, input.propertyId);
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const tid = ctx.tenantId;
    const pid = input.propertyId;
    const now = ctx.clock.now();
    const dates = Array.from({ length: days }, (_, i) => addDays(input.from, i));

    const types = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, pid)).orderBy(asc(schema.roomTypes.sortOrder), asc(schema.roomTypes.code));
    const rooms = await tx.select().from(schema.rooms).where(and(eq(schema.rooms.propertyId, pid), eq(schema.rooms.active, true))).orderBy(asc(schema.rooms.number));

    const claims = rowsOf<{ room_id: string; stay_date: string; owner_type: CalendarBar['kind'] | 'reservation_item' | 'group_block'; owner_id: string; reservation_id: string | null; code: string | null; source: string | null; status: string | null; version: number | null; item_version: number | null; fixed: boolean | null; guest: string | null; reason: string | null; expires_at: string | null; group_name: string | null }>(
      await tx.execute(sql`
        SELECT c.room_id, c.stay_date, c.owner_type, c.owner_id, r.id AS reservation_id, r.code, r.source, i.status, r.version, i.version AS item_version, i.assignment_fixed AS fixed, g.full_name AS guest, m.reason, h.expires_at, gb.name AS group_name
        FROM room_night_claims c
        LEFT JOIN group_blocks gb ON c.owner_type = 'group_block' AND gb.tenant_id = c.tenant_id AND gb.id = c.owner_id
        LEFT JOIN reservation_items i ON c.owner_type = 'reservation_item' AND i.tenant_id = c.tenant_id AND i.id = c.owner_id
        LEFT JOIN reservations r ON r.tenant_id = i.tenant_id AND r.id = i.reservation_id
        LEFT JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN maintenance_blocks m ON c.owner_type = 'maintenance' AND m.tenant_id = c.tenant_id AND m.id = c.owner_id
        LEFT JOIN inventory_holds h ON c.owner_type = 'hold' AND h.tenant_id = c.tenant_id AND h.id = c.owner_id
        WHERE c.tenant_id = ${tid}::uuid AND c.property_id = ${pid}::uuid AND c.stay_date >= ${input.from}::date AND c.stay_date < ${input.to}::date
          AND (c.owner_type <> 'hold' OR (h.status = 'active' AND h.expires_at > ${now}))
        ORDER BY c.room_id, c.owner_id, c.stay_date`),
    );
    const bars: CalendarBar[] = [];
    const KIND: Record<string, CalendarBar['kind']> = { reservation_item: 'reservation', hold: 'hold', maintenance: 'maintenance', group_block: 'group' };
    for (const c of claims) {
      const date = String(c.stay_date).slice(0, 10);
      const last = bars.at(-1);
      if (last && last.id === `${c.owner_id}:${c.room_id}:${last.from}` && last.to === date) {
        last.to = addDays(date, 1);
        continue;
      }
      const kind = KIND[c.owner_type] as CalendarBar['kind'];
      bars.push({
        id: `${c.owner_id}:${c.room_id}:${date}`,
        kind,
        roomId: c.room_id,
        from: date,
        to: addDays(date, 1),
        label: kind === 'reservation' ? (c.guest as string) : kind === 'maintenance' ? (c.reason as string) : kind === 'hold' ? 'Checkout hold' : (c.group_name ?? 'Group block'),
        reservationId: c.reservation_id ?? undefined,
        itemId: kind === 'reservation' ? c.owner_id : undefined,
        code: c.code ?? undefined,
        source: c.source ?? undefined,
        status: c.status ?? undefined,
        version: c.version ?? undefined,
        itemVersion: c.item_version ?? undefined,
        assignmentFixed: c.fixed ?? undefined,
        expiresAt: c.expires_at ? new Date(c.expires_at).toISOString() : undefined,
      });
    }

    // The same count as Today and channel availability, so an overstaying guest's room is never shown as free.
    const cells = await roomTypeOccupancyTx(tx, ctx, { propertyId: pid, from: input.from, to: input.to, businessDate: state?.businessDate ?? input.from });
    const dayMap: CalendarView['days'] = {};
    for (const date of dates) {
      dayMap[date] = {};
      for (const t of types) {
        const c = cells.find((x) => x.roomTypeId === t.id && x.stayDate === date);
        const capacity = c?.capacity ?? rooms.filter((r) => r.roomTypeId === t.id).length;
        (dayMap[date] as Record<string, unknown>)[t.id] = { capacity, outOfOrder: c?.outOfOrder ?? 0, committed: (c?.committed ?? 0) + (c?.overstays ?? 0), holds: c?.holds ?? 0, available: c?.available ?? capacity };
      }
    }

    const [plan] = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, pid), eq(schema.ratePlans.kind, 'public'), eq(schema.ratePlans.active, true))).orderBy(asc(schema.ratePlans.code)).limit(1);
    const rates: CalendarView['rates'] = {};
    if (plan) {
      const rows = rowsOf<{ room_type_id: string; stay_date: string; amount_minor: number }>(
        await tx.execute(sql`SELECT room_type_id, stay_date, amount_minor FROM rate_days WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND rate_plan_id = ${plan.id}::uuid AND stay_date >= ${input.from}::date AND stay_date < ${input.to}::date`),
      );
      for (const r of rows) {
        const bucket = (rates[r.room_type_id] ??= {});
        bucket[String(r.stay_date).slice(0, 10)] = r.amount_minor;
      }
    }

    const unallocated = rowsOf<{ id: string; code: string; guest: string; check_in: string; check_out: string; room_type_id: string | null }>(
      await tx.execute(sql`
        SELECT r.id, r.code, g.full_name AS guest, i.check_in, i.check_out, i.room_type_id
        FROM reservations r JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        JOIN reservation_items i ON i.tenant_id = r.tenant_id AND i.reservation_id = r.id
        WHERE r.tenant_id = ${tid}::uuid AND r.property_id = ${pid}::uuid AND r.status = 'confirmed' AND r.allocation_status = 'unallocated'
          AND i.check_in < ${input.to}::date AND i.check_out > ${input.from}::date`),
    );

    return {
      from: input.from,
      to: input.to,
      businessDate: state?.businessDate as string,
      dates,
      roomTypes: types.map((t) => ({ id: t.id, code: t.code, name: t.name, rooms: rooms.filter((r) => r.roomTypeId === t.id).map((r) => ({ id: r.id, number: r.number, condition: r.condition, floor: r.floor })) })),
      bars,
      days: dayMap,
      rates,
      ratePlan: plan ? { id: plan.id, name: plan.name } : null,
      unallocated: unallocated.map((u) => ({ reservationId: u.id, code: u.code, guestName: u.guest, checkIn: String(u.check_in).slice(0, 10), checkOut: String(u.check_out).slice(0, 10), roomTypeId: u.room_type_id })),
      connections,
    };
  });
}

export interface ReservationRow {
  id: string;
  code: string;
  status: string;
  allocationStatus: string;
  source: string;
  guestName: string;
  /** Null for an opening balance from the previous system, which has no stay here. */
  checkIn: string | null;
  checkOut: string | null;
  rooms: string[];
  bookedTotalMinor: number;
  balanceMinor: number;
  version: number;
}

export async function listReservations(ctx: Ctx, input: { propertyId: string; search?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number }): Promise<{ rows: ReservationRow[]; hasMore: boolean }> {
  const limit = Math.min(input.limit ?? 50, 200);
  const offset = input.offset ?? 0;
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const pattern = input.search ? `%${input.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const rows = rowsOf<{ id: string; code: string; status: string; allocation_status: string; source: string; guest: string; check_in: string; check_out: string; rooms: string[] | null; booked_total_minor: number; balance: number; version: number }>(
      await tx.execute(sql`
        SELECT r.id, r.code, r.status, r.allocation_status, r.source, g.full_name AS guest, r.booked_total_minor, r.version,
          (SELECT MIN(i.check_in) FROM reservation_items i WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id) AS check_in,
          (SELECT MAX(i.check_out) FROM reservation_items i WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id) AS check_out,
          (SELECT array_agg(DISTINCT rm.number) FROM reservation_items i
             JOIN assignment_segments s ON s.tenant_id = i.tenant_id AND s.item_id = i.id AND s.ended_at IS NULL
             JOIN rooms rm ON rm.tenant_id = s.tenant_id AND rm.id = s.room_id
           WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id) AS rooms,
          COALESCE((SELECT SUM(${BALANCE}) FROM folios f WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id), 0) AS balance
        FROM reservations r JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.property_id = ${input.propertyId}::uuid
          ${pattern ? sql`AND (g.full_name ILIKE ${pattern} OR r.code ILIKE ${pattern} OR g.phone ILIKE ${pattern} OR r.external_ref ILIKE ${pattern})` : sql``}
          ${input.status ? sql`AND r.status = ${input.status}` : sql``}
          ${input.from && input.to ? sql`AND EXISTS (SELECT 1 FROM reservation_items i WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id AND i.check_in < ${input.to}::date AND i.check_out > ${input.from}::date)` : sql``}
        -- Newest booking first. booked_at is StayOps' clock when the reservation was created, for every source.
        ORDER BY r.booked_at DESC, r.id LIMIT ${limit + 1} OFFSET ${offset}`),
    );
    return {
      rows: rows.slice(0, limit).map((r) => ({
        id: r.id,
        code: r.code,
        status: r.status,
        allocationStatus: r.allocation_status,
        source: r.source,
        guestName: r.guest,
        checkIn: r.check_in ? String(r.check_in).slice(0, 10) : null,
        checkOut: r.check_out ? String(r.check_out).slice(0, 10) : null,
        rooms: r.rooms ?? [],
        bookedTotalMinor: r.booked_total_minor,
        balanceMinor: r.balance,
        version: r.version,
      })),
      hasMore: rows.length > limit,
    };
  });
}

export interface BalanceRow {
  folioId: string;
  reservationId: string;
  reservationCode: string;
  guestName: string;
  payerType: string;
  payerName: string;
  balanceMinor: number;
  folioStatus: string;
  oldestServiceDate: string | null;
  ageDays: number;
}

export async function guestBalances(ctx: Ctx, propertyId: string): Promise<{ rows: BalanceRow[]; totalByPayer: Record<string, number>; aging: Record<'current' | 'd30' | 'd60' | 'd90', number> }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await loadProperty(tx, ctx, propertyId);
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
    const rows = rowsOf<{ folio_id: string; reservation_id: string; code: string; guest: string; payer_type: string; company: string | null; connection: string | null; balance: number; status: string; oldest: string | null }>(
      await tx.execute(sql`
        SELECT f.id AS folio_id, r.id AS reservation_id, r.code, g.full_name AS guest, f.payer_type, co.name AS company, cc.display_name AS connection, f.status, ${BALANCE} AS balance,
          (SELECT MIN(c.service_date) FROM folio_charges c WHERE c.tenant_id = f.tenant_id AND c.folio_id = f.id) AS oldest
        FROM folios f JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN companies co ON co.tenant_id = f.tenant_id AND co.id = f.company_id
        LEFT JOIN channel_connections cc ON cc.tenant_id = r.tenant_id AND cc.id = r.connection_id
        WHERE f.tenant_id = ${ctx.tenantId}::uuid AND f.property_id = ${propertyId}::uuid AND ${BALANCE} <> 0
        ORDER BY ${BALANCE} DESC LIMIT 500`),
    );
    const today = state?.businessDate as string;
    const mapped: BalanceRow[] = rows.map((r) => {
      const oldest = r.oldest ? String(r.oldest).slice(0, 10) : null;
      return {
        folioId: r.folio_id,
        reservationId: r.reservation_id,
        reservationCode: r.code,
        guestName: r.guest,
        payerType: r.payer_type,
        payerName: r.payer_type === 'guest' ? r.guest : r.company ?? r.connection ?? r.payer_type,
        balanceMinor: r.balance,
        folioStatus: r.status,
        oldestServiceDate: oldest,
        ageDays: oldest ? Math.max(0, diffDays(oldest, today)) : 0,
      };
    });
    const totalByPayer: Record<string, number> = {};
    const aging = { current: 0, d30: 0, d60: 0, d90: 0 };
    for (const r of mapped) {
      if (r.balanceMinor <= 0) continue;
      totalByPayer[r.payerType] = (totalByPayer[r.payerType] ?? 0) + r.balanceMinor;
      const bucket = r.ageDays > 90 ? 'd90' : r.ageDays > 60 ? 'd60' : r.ageDays > 30 ? 'd30' : 'current';
      aging[bucket] += r.balanceMinor;
    }
    return { rows: mapped, totalByPayer, aging };
  });
}
