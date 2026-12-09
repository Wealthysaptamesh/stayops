import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, businessDateFor, can, roundHalfUpDiv, type Role } from '@stayops/domain';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { conflict, forbidden, invalid, notFound } from './errors';
import { movementsForDate, overdueForDate, type OverdueItem } from './movements';
import { loadProperty } from './property';
import { ensureEarnedChargesPosted } from './stay';
import { audit, emit, rowsOf } from './support';

export interface CloseCheck {
  code: string;
  severity: 'blocking' | 'warning' | 'info';
  message: string;
  count: number;
  refs: string[];
  /**
   * A blocking check the owner may still close past, one item at a time: each ref needs its own reason, under the
   * waiver key `<code>:<ref>`.
   */
  waivablePerItem?: boolean;
  /** Per ref, what Today shows: days overdue and the amount. */
  details?: Record<string, { label: string; daysOverdue: number; amountMinor: number }>;
}

/** The waiver key for one item of a per-item check. */
export const itemWaiverKey = (code: string, ref: string) => `${code}:${ref}`;

export interface CloseSnapshot {
  businessDate: string;
  generatedAt: string;
  availableRoomNights: number;
  occupiedRoomNights: number;
  occupancyBp: number | null;
  roomRevenueNetMinor: number;
  /** Room charges posted today for earlier nights: late arrivals and corrections. Outside ADR, inside the ledger. */
  priorDateRoomRevenueNetMinor: number;
  addonRevenueNetMinor: number;
  policyRevenueNetMinor: number;
  taxMinor: number;
  adrMinor: number | null;
  revparMinor: number | null;
  collectionsByMethod: Record<string, number>;
  refundsMinor: number;
  collectionsNetMinor: number;
  arrivals: number;
  departures: number;
  noShows: number;
  cancellations: number;
  controlTotals: {
    chargesGrossMinor: number;
    chargesNetMinor: number;
    chargesTaxMinor: number;
    paymentsMinor: number;
    journalDebitMinor: number;
    journalCreditMinor: number;
  };
  ledger: Array<{ code: string; name: string; debitMinor: number; creditMinor: number }>;
  waivers: Record<string, string>;
  checks: CloseCheck[];
  inputWatermark: number;
}

export interface CloseResult {
  runId: string;
  status: string;
  businessDate: string;
  nextBusinessDate: string;
}

async function collectChecks(tx: Tx, ctx: Ctx, propertyId: string, date: string): Promise<CloseCheck[]> {
  const tid = ctx.tenantId;
  const checks: CloseCheck[] = [];
  const add = (code: string, severity: CloseCheck['severity'], message: string, refs: string[]) => {
    if (refs.length) checks.push({ code, severity, message, count: refs.length, refs });
  };
  const ids = async (query: ReturnType<typeof sql>) => rowsOf<{ ref: string }>(await tx.execute(query)).map((r) => r.ref);

  // The open date must never run ahead of the calendar. Otherwise tonight's bookings land on a day that has not happened.
  const property = await loadProperty(tx, ctx, propertyId);
  const calendarDate = businessDateFor(ctx.clock.now(), property.timezone, property.cutoverTime);
  if (date > calendarDate) add('date_not_started', 'blocking', 'This business date has not started yet. Close it on that day.', [date]);

  add(
    'unbalanced_journals',
    'blocking',
    'Journal entries on this date do not balance',
    await ids(sql`SELECT e.id AS ref FROM journal_entries e JOIN journal_lines l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
      WHERE e.tenant_id = ${tid}::uuid AND e.property_id = ${propertyId}::uuid AND e.business_date = ${date}::date
      GROUP BY e.id HAVING SUM(l.debit_minor) <> SUM(l.credit_minor)`),
  );
  add(
    'duplicate_payments',
    'blocking',
    'The same provider payment is recorded more than once',
    await ids(sql`SELECT provider_payment_id AS ref FROM payments
      WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND provider_payment_id IS NOT NULL
      GROUP BY provider, provider_payment_id HAVING count(*) > 1`),
  );
  add(
    'posted_without_charge',
    'blocking',
    'A night is marked posted but has no charge. Contact support before closing.',
    await ids(sql`SELECT s.id AS ref FROM charge_schedule_lines s
      LEFT JOIN folio_charges c ON c.tenant_id = s.tenant_id AND c.item_id = s.item_id AND c.service_date = s.service_date AND c.component_id = s.component_id
      WHERE s.tenant_id = ${tid}::uuid AND s.property_id = ${propertyId}::uuid AND s.status = 'posted' AND s.service_date <= ${date}::date AND c.id IS NULL`),
  );
  // The same arrivals and departures Today shows, so the two screens never disagree.
  const movements = await movementsForDate(tx, ctx, propertyId, date);
  add(
    'unresolved_arrivals',
    'warning',
    'Arrivals not checked in. Check them in, mark no-show, or record why they stay open.',
    [...new Set(movements.arrivals.filter((m) => m.itemStatus === 'confirmed').map((m) => m.code))],
  );
  add(
    'unresolved_departures',
    'warning',
    'Departures due today and not checked out',
    [...new Set(movements.departures.filter((m) => m.itemStatus === 'checked_in' && m.daysOverdue === 0).map((m) => m.code))],
  );
  // Past-date departures and money left unpaid after departure block the close. The owner can close past them one by
  // one, each with its own reason, so nothing is carried forward unnamed.
  const overdue = await overdueForDate(tx, ctx, propertyId, date);
  // A waiver given for one item at an earlier close stands until the item is resolved, so the owner is not asked
  // again every night. Those items stay listed, as information.
  const waivedBefore = new Set(
    rowsOf<{ k: string }>(await tx.execute(sql`SELECT DISTINCT jsonb_object_keys(waivers) AS k FROM day_close_runs WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'closed' AND business_date < ${date}::date`)).map((r) => r.k),
  );
  const perItem = (code: string, message: string, items: OverdueItem[]) => {
    const detail = (list: OverdueItem[]) => Object.fromEntries(list.map((i) => [i.code, { label: i.guestName, daysOverdue: i.daysOverdue, amountMinor: i.amountMinor }]));
    const fresh = items.filter((i) => !waivedBefore.has(itemWaiverKey(code, i.code)));
    const carried = items.filter((i) => waivedBefore.has(itemWaiverKey(code, i.code)));
    if (fresh.length) checks.push({ code, severity: 'blocking', message, count: fresh.length, refs: fresh.map((i) => i.code), waivablePerItem: true, details: detail(fresh) });
    if (carried.length) checks.push({ code: `${code}_waived`, severity: 'info', message: `${message}, waived at an earlier close and still open`, count: carried.length, refs: carried.map((i) => i.code), details: detail(carried) });
  };
  perItem('overdue_departures', 'Guests in house past their departure date', overdue.departures);
  perItem('unpaid_balances', 'Guests who left with a balance unpaid', overdue.unpaid);
  add(
    'open_cash_shifts',
    'warning',
    'Cash shifts still open',
    await ids(sql`SELECT id::text AS ref FROM cash_shifts WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'open'`),
  );
  add(
    'unreviewed_shift_variances',
    'warning',
    'Closed shifts with a cash variance awaiting review',
    await ids(sql`SELECT id::text AS ref FROM cash_shifts WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'closed' AND variance_minor <> 0`),
  );
  add(
    'open_allocation_exceptions',
    'warning',
    'Reservations or payments need an allocation decision',
    await ids(sql`SELECT id::text AS ref FROM allocation_exceptions WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'open'`),
  );
  add(
    'failed_publications',
    'warning',
    'Channel updates failed or are unconfirmed',
    await ids(sql`SELECT id::text AS ref FROM channel_publications WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND state IN ('failed', 'unknown')`),
  );
  add(
    'pending_expenses',
    'info',
    'Expenses awaiting approval are not in the ledger yet',
    await ids(sql`SELECT id::text AS ref FROM expenses WHERE tenant_id = ${tid}::uuid AND property_id = ${propertyId}::uuid AND status = 'pending_approval'`),
  );
  return checks;
}

const currentDate = async (tx: Tx, ctx: Ctx, propertyId: string) => {
  const [state] = await tx.select().from(schema.propertyCloseState).where(and(eq(schema.propertyCloseState.tenantId, ctx.tenantId), eq(schema.propertyCloseState.propertyId, propertyId)));
  if (!state) throw notFound('Property');
  return state;
};

/** Read-only view of what close will find. Safe to call while people are working. */
export async function getCloseChecks(ctx: Ctx, propertyId: string): Promise<CloseCheck[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const state = await currentDate(tx, ctx, propertyId);
    return collectChecks(tx, ctx, propertyId, state.businessDate);
  });
}

const watermark = async (tx: Tx, ctx: Ctx, propertyId: string) => {
  const [row] = rowsOf<{ mark: number }>(
    await tx.execute(sql`SELECT COALESCE(MAX(id), 0) AS mark FROM close_input_changes WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid`),
  );
  return row?.mark ?? 0;
};

interface BeginInput {
  propertyId: string;
  businessDate: string;
  waivers: Record<string, string>;
  /**
   * The role of the person closing. When given, as the API always does, only a role allowed to waive may close past a
   * warning, and each reason must say something. Internal callers that omit it are trusted.
   */
  actorRole?: Role;
}

/** A reason has to say why, not just be there. */
export const MIN_WAIVER_REASON = 10;

function assertChecksPass(checks: CloseCheck[], waivers: Record<string, string>, actorRole?: Role): void {
  const reasoned = (key: string) => (waivers[key]?.trim().length ?? 0) >= (actorRole === undefined ? 1 : MIN_WAIVER_REASON);
  // A per-item check passes only when every one of its items has its own reason. Otherwise it blocks like any other.
  const blocking = checks.filter((c) => c.severity === 'blocking' && !(c.waivablePerItem && c.refs.every((ref) => reasoned(itemWaiverKey(c.code, ref)))));
  if (blocking.length) throw conflict('close_blocked', 'Close is blocked until these are fixed', { checks: blocking });
  const itemWaived = checks.filter((c) => c.severity === 'blocking' && c.waivablePerItem);
  if (itemWaived.length && actorRole !== undefined && !can(actorRole, 'day_close.waive')) {
    throw forbidden('Only the owner can close the day past a failed check. Fix the checks, or ask the owner to close.');
  }
  const warnings = checks.filter((c) => c.severity === 'warning');
  if (warnings.length && actorRole !== undefined && !can(actorRole, 'day_close.waive')) {
    throw forbidden('Only the owner can close the day past a failed check. Fix the checks, or ask the owner to close.');
  }
  const missing = warnings.filter((c) => !waivers[c.code]?.trim());
  if (missing.length) throw invalid('waiver_required', 'Each warning needs a recorded reason before closing', { checks: missing });
  const short = actorRole === undefined ? [] : warnings.filter((c) => (waivers[c.code]?.trim().length ?? 0) < MIN_WAIVER_REASON);
  if (short.length) throw invalid('waiver_reason_short', `Each reason needs at least ${MIN_WAIVER_REASON} characters`, { checks: short });
}

/** Creates or resumes the single run for this property and date, revalidating checks every time. */
async function begin(ctx: Ctx, input: BeginInput): Promise<typeof schema.dayCloseRuns.$inferSelect> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    // Waits for every mutator already inside the fence. Change IDs are handed out before commit, so without this a
    // transaction still in flight could hold an ID below the mark and be missed by posting and by the final comparison.
    await tx.execute(sql`SELECT 1 FROM property_close_state WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${input.propertyId}::uuid FOR UPDATE`);
    const state = await currentDate(tx, ctx, input.propertyId);
    const [existingRun] = await tx
      .select()
      .from(schema.dayCloseRuns)
      .where(and(eq(schema.dayCloseRuns.propertyId, input.propertyId), eq(schema.dayCloseRuns.businessDate, input.businessDate)));
    if (existingRun?.status === 'closed') return existingRun;
    if (input.businessDate !== state.businessDate) throw conflict('wrong_business_date', `The open business date is ${state.businessDate}`);

    const checks = await collectChecks(tx, ctx, input.propertyId, input.businessDate);
    assertChecksPass(checks, input.waivers, input.actorRole);
    // Each waived check is recorded on its own, with who waived it and why.
    for (const check of checks.filter((c) => c.severity === 'warning')) {
      await audit(tx, ctx, { propertyId: input.propertyId, action: 'day_close.waive', entityType: 'day_close_check', entityId: check.code, summary: { businessDate: input.businessDate, check: check.code, count: check.count, reason: input.waivers[check.code]?.trim() } });
    }
    for (const check of checks.filter((c) => c.waivablePerItem)) {
      for (const ref of check.refs) {
        await audit(tx, ctx, { propertyId: input.propertyId, action: 'day_close.waive', entityType: 'day_close_check', entityId: itemWaiverKey(check.code, ref), summary: { businessDate: input.businessDate, check: check.code, item: ref, detail: check.details?.[ref], reason: input.waivers[itemWaiverKey(check.code, ref)]?.trim() } });
      }
    }
    const mark = await watermark(tx, ctx, input.propertyId);
    const values = { status: 'posting' as const, inputWatermark: mark, checks, waivers: input.waivers, error: null };
    await tx
      .insert(schema.dayCloseRuns)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, businessDate: input.businessDate, startedBy: ctx.actor, startedAt: ctx.clock.now(), ...values })
      // A slower run must never overwrite a close that finished between the read above and this write.
      .onConflictDoUpdate({ target: [schema.dayCloseRuns.tenantId, schema.dayCloseRuns.propertyId, schema.dayCloseRuns.businessDate], set: values, where: ne(schema.dayCloseRuns.status, 'closed') });
    const [run] = await tx
      .select()
      .from(schema.dayCloseRuns)
      .where(and(eq(schema.dayCloseRuns.propertyId, input.propertyId), eq(schema.dayCloseRuns.businessDate, input.businessDate)));
    return run as typeof schema.dayCloseRuns.$inferSelect;
  });
}

/** Posts every eligible night in short per-stay transactions. Idempotent, so a crash can simply run it again. */
async function post(ctx: Ctx, runId: string): Promise<{ posted: number }> {
  const run = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.select().from(schema.dayCloseRuns).where(eq(schema.dayCloseRuns.id, runId));
    return row;
  });
  if (!run) throw notFound('Close run');
  const through = addDays(run.businessDate, 1);
  const items = await withTenant(ctx.db, ctx.tenantId, async (tx) =>
    rowsOf<{ id: string }>(
      await tx.execute(sql`
        SELECT DISTINCT i.id FROM reservation_items i
        JOIN charge_schedule_lines s ON s.tenant_id = i.tenant_id AND s.item_id = i.id
        WHERE i.tenant_id = ${ctx.tenantId}::uuid AND i.property_id = ${run.propertyId}::uuid
          AND i.status = 'checked_in' AND s.status = 'scheduled' AND s.service_date < ${through}::date`),
    ),
  );
  let posted = 0;
  for (const item of items) {
    const result = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
      // Holding the fence stops this posting from landing behind a finalization already in progress.
      const [state] = rowsOf<{ business_date: string }>(
        await tx.execute(sql`SELECT business_date FROM property_close_state WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${run.propertyId}::uuid FOR SHARE`),
      );
      if (state?.business_date !== run.businessDate) return { posted: 0 };
      return ensureEarnedChargesPosted(tx, ctx, item.id, through, run.businessDate);
    });
    posted += result.posted;
  }
  await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .update(schema.dayCloseRuns)
      .set({ status: 'reconciling', progress: { posted, at: ctx.clock.now().toISOString() } })
      .where(and(eq(schema.dayCloseRuns.id, runId), ne(schema.dayCloseRuns.status, 'closed'))),
  );
  return { posted };
}

async function buildSnapshot(tx: Tx, ctx: Ctx, run: typeof schema.dayCloseRuns.$inferSelect): Promise<CloseSnapshot> {
  const tid = ctx.tenantId;
  const pid = run.propertyId;
  const d = run.businessDate;
  const one = async <T>(query: ReturnType<typeof sql>) => rowsOf<T>(await tx.execute(query))[0] as T;

  const rooms = await one<{ capacity: number; ooo: number; occupied: number }>(sql`
    SELECT
      (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND active) AS capacity,
      (SELECT count(*) FROM room_night_claims WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND stay_date = ${d}::date AND owner_type = 'maintenance') AS ooo,
      (SELECT count(*) FROM room_night_claims c JOIN reservation_items i ON i.tenant_id = c.tenant_id AND i.id = c.owner_id
        WHERE c.tenant_id = ${tid}::uuid AND c.property_id = ${pid}::uuid AND c.stay_date = ${d}::date AND c.owner_type = 'reservation_item'
          AND i.status IN ('checked_in', 'checked_out')) AS occupied`);
  const revenue = await one<{ room: number; prior_room: number; addon: number; policy: number; tax: number; gross: number; net: number }>(sql`
    SELECT COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'room' AND service_date = ${d}::date), 0) AS room,
           COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'room' AND service_date <> ${d}::date), 0) AS prior_room,
           COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'addon'), 0) AS addon,
           COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'policy'), 0) AS policy,
           COALESCE(SUM(tax_minor), 0) AS tax, COALESCE(SUM(gross_minor), 0) AS gross, COALESCE(SUM(net_minor), 0) AS net
    -- Opening balances are money already owed from the old system. They post to equity, not to today's revenue.
    FROM folio_charges WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = ${d}::date AND kind <> 'opening'`);
  // A settlement's matched bills include what the channel kept. Only what reached the bank counts as collected.
  const methods = rowsOf<{ method: string; amount: number }>(
    await tx.execute(sql`SELECT method, SUM(amount) AS amount FROM (
        SELECT method, amount_minor AS amount FROM payments WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = ${d}::date AND method NOT IN ('ota_collected', 'company_credit')
        UNION ALL
        SELECT 'settlement', received_minor FROM settlements WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = ${d}::date
      ) m GROUP BY method ORDER BY method`),
  );
  const refunds = await one<{ amount: number }>(sql`SELECT COALESCE(SUM(amount_minor), 0) AS amount FROM refunds
    WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = ${d}::date AND status = 'completed'`);
  const movement = await one<{ arrivals: number; departures: number; no_shows: number; cancellations: number }>(sql`
    SELECT
      (SELECT count(*) FROM reservation_items WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND check_in = ${d}::date AND status IN ('checked_in', 'checked_out')) AS arrivals,
      (SELECT count(*) FROM reservation_items WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND actual_departure = ${d}::date AND status = 'checked_out') AS departures,
      (SELECT count(*) FROM reservation_items WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND check_in = ${d}::date AND status = 'no_show') AS no_shows,
      (SELECT count(*) FROM reservations WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND status = 'cancelled' AND cancelled_business_date = ${d}::date) AS cancellations`);
  const ledger = rowsOf<{ code: string; name: string; debit: number; credit: number }>(
    await tx.execute(sql`SELECT a.code, a.name, COALESCE(SUM(l.debit_minor), 0) AS debit, COALESCE(SUM(l.credit_minor), 0) AS credit
      FROM journal_lines l JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
      JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = ${tid}::uuid AND e.property_id = ${pid}::uuid AND e.business_date = ${d}::date
      GROUP BY a.code, a.name ORDER BY a.code`),
  );
  const available = rooms.capacity - rooms.ooo;
  const paymentsMinor = methods.reduce((s, m) => s + m.amount, 0);
  return {
    businessDate: d,
    generatedAt: ctx.clock.now().toISOString(),
    availableRoomNights: available,
    occupiedRoomNights: rooms.occupied,
    occupancyBp: available > 0 ? roundHalfUpDiv(rooms.occupied * 10_000, available) : null,
    roomRevenueNetMinor: revenue.room,
    priorDateRoomRevenueNetMinor: revenue.prior_room,
    addonRevenueNetMinor: revenue.addon,
    policyRevenueNetMinor: revenue.policy,
    taxMinor: revenue.tax,
    adrMinor: rooms.occupied > 0 ? roundHalfUpDiv(revenue.room, rooms.occupied) : null,
    revparMinor: available > 0 ? roundHalfUpDiv(revenue.room, available) : null,
    collectionsByMethod: Object.fromEntries(methods.map((m) => [m.method, m.amount])),
    refundsMinor: refunds.amount,
    collectionsNetMinor: paymentsMinor - refunds.amount,
    arrivals: movement.arrivals,
    departures: movement.departures,
    noShows: movement.no_shows,
    cancellations: movement.cancellations,
    controlTotals: {
      chargesGrossMinor: revenue.gross,
      chargesNetMinor: revenue.net,
      chargesTaxMinor: revenue.tax,
      paymentsMinor,
      journalDebitMinor: ledger.reduce((s, l) => s + l.debit, 0),
      journalCreditMinor: ledger.reduce((s, l) => s + l.credit, 0),
    },
    ledger: ledger.map((l) => ({ code: l.code, name: l.name, debitMinor: l.debit, creditMinor: l.credit })),
    waivers: run.waivers as Record<string, string>,
    checks: run.checks as CloseCheck[],
    inputWatermark: run.inputWatermark ?? 0,
  };
}

/** Control totals must tie to the ledger: revenue and tax in the journals equal charges posted on this date. */
function reconcile(snapshot: CloseSnapshot): string | null {
  const by = (prefix: string) => snapshot.ledger.filter((l) => l.code.startsWith(prefix)).reduce((s, l) => s + l.creditMinor - l.debitMinor, 0);
  const revenueInLedger = by('40');
  const taxInLedger = by('2200-');
  if (revenueInLedger !== snapshot.controlTotals.chargesNetMinor) {
    return `Revenue in ledger ${revenueInLedger} does not match charges ${snapshot.controlTotals.chargesNetMinor}`;
  }
  if (taxInLedger !== snapshot.controlTotals.chargesTaxMinor) {
    return `Tax in ledger ${taxInLedger} does not match charges ${snapshot.controlTotals.chargesTaxMinor}`;
  }
  if (snapshot.controlTotals.journalDebitMinor !== snapshot.controlTotals.journalCreditMinor) return 'Ledger does not balance for this date';
  return null;
}

/**
 * Short transaction that blocks concurrent posting, revalidates the input watermark and writes the immutable snapshot.
 * If anything changed since validation it finalizes nothing, and the caller reconciles the delta and retries.
 */
async function finalize(ctx: Ctx, runId: string, passMark?: number): Promise<{ finalized: boolean; reason?: 'inputs_changed' }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select().from(schema.dayCloseRuns).where(eq(schema.dayCloseRuns.id, runId));
    if (!peek) throw notFound('Close run');
    const [state] = rowsOf<{ business_date: string }>(
      await tx.execute(sql`SELECT business_date FROM property_close_state WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${peek.propertyId}::uuid FOR UPDATE`),
    );
    const [run] = await tx.select().from(schema.dayCloseRuns).where(eq(schema.dayCloseRuns.id, runId));
    if (!run) throw notFound('Close run');
    if (run.status === 'closed') return { finalized: true };
    if (state?.business_date !== run.businessDate) throw conflict('wrong_business_date', `The open business date is ${state?.business_date}`);
    // Compared with the mark this pass posted against. Another run may have refreshed the one stored on the row.
    if ((await watermark(tx, ctx, run.propertyId)) !== (passMark ?? run.inputWatermark)) return { finalized: false, reason: 'inputs_changed' };
    // The last word, however the night was missed: a guest in house with an earned night unposted cannot be closed over.
    const [unposted] = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*) AS n FROM charge_schedule_lines s JOIN reservation_items i ON i.tenant_id = s.tenant_id AND i.id = s.item_id
        WHERE s.tenant_id = ${ctx.tenantId}::uuid AND s.property_id = ${run.propertyId}::uuid AND i.status = 'checked_in' AND s.status = 'scheduled' AND s.service_date <= ${run.businessDate}::date`),
    );
    if ((unposted?.n ?? 0) > 0) return { finalized: false, reason: 'inputs_changed' };

    const snapshot = await buildSnapshot(tx, ctx, run);
    const mismatch = reconcile(snapshot);
    if (mismatch) {
      await tx.update(schema.dayCloseRuns).set({ status: 'failed', error: mismatch }).where(eq(schema.dayCloseRuns.id, run.id));
      await emit(tx, ctx, { propertyId: run.propertyId, type: 'day_close.failed', aggregateId: run.id, payload: { error: mismatch } });
      return { finalized: false };
    }
    await tx.insert(schema.dayCloseSnapshots).values({ tenantId: ctx.tenantId, propertyId: run.propertyId, businessDate: run.businessDate, runId: run.id, snapshot });
    await tx.update(schema.dayCloseRuns).set({ status: 'closed', finishedAt: ctx.clock.now() }).where(eq(schema.dayCloseRuns.id, run.id));
    await tx
      .update(schema.propertyCloseState)
      .set({ businessDate: addDays(run.businessDate, 1), lastClosedDate: run.businessDate })
      .where(and(eq(schema.propertyCloseState.tenantId, ctx.tenantId), eq(schema.propertyCloseState.propertyId, run.propertyId)));
    await emit(tx, ctx, { propertyId: run.propertyId, type: 'day_close.completed', aggregateId: run.id, payload: { businessDate: run.businessDate } });
    await audit(tx, ctx, { propertyId: run.propertyId, action: 'day_close.complete', entityType: 'day_close_run', entityId: run.id, summary: { businessDate: run.businessDate, waivers: run.waivers } });
    return { finalized: true };
  });
}

export const closeSteps = { begin, post, finalize };

const MAX_PASSES = 6;

/** Validate → post → reconcile → finalize, repeating while inputs keep changing. Safe to run again at any point. */
export async function runDayClose(ctx: Ctx, input: BeginInput): Promise<CloseResult> {
  const result = (runId: string, status: string): CloseResult => ({
    runId,
    status,
    businessDate: input.businessDate,
    nextBusinessDate: addDays(input.businessDate, 1),
  });
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const run = await begin(ctx, input);
    if (run.status === 'closed') return result(run.id, 'closed');
    await post(ctx, run.id);
    const outcome = await finalize(ctx, run.id, run.inputWatermark ?? 0);
    if (outcome.finalized) return result(run.id, 'closed');
    if (!outcome.reason) {
      const failed = await withTenant(ctx.db, ctx.tenantId, async (tx) => (await tx.select().from(schema.dayCloseRuns).where(eq(schema.dayCloseRuns.id, run.id)))[0]);
      throw conflict('reconciliation_failed', failed?.error ?? 'Close could not reconcile to the ledger');
    }
  }
  throw conflict('close_inputs_busy', 'Reservations keep changing during close. Try again when the desk is quiet.');
}

export async function getCloseSnapshot(ctx: Ctx, propertyId: string, businessDate: string): Promise<CloseSnapshot> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.dayCloseSnapshots)
      .where(and(eq(schema.dayCloseSnapshots.propertyId, propertyId), eq(schema.dayCloseSnapshots.businessDate, businessDate)));
    if (!row) throw notFound('Close snapshot');
    return row.snapshot as CloseSnapshot;
  });
}

export async function listCloseRuns(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx.select().from(schema.dayCloseRuns).where(eq(schema.dayCloseRuns.propertyId, propertyId)).orderBy(sql`${schema.dayCloseRuns.businessDate} DESC`).limit(60),
  );
}

export interface WaiverSummary {
  /** Checks waived in closes of the last 30 business days. */
  last30Days: number;
  /** Closed days in a row, ending with the latest, that waived at least one check. */
  consecutiveDays: number;
}

/** How often checks are waived. Three days in a row is a pattern the owner should see. */
export const WAIVER_STREAK_ALERT = 3;

export async function waiverSummaryTx(tx: Tx, ctx: Ctx, propertyId: string): Promise<WaiverSummary> {
  const runs = await tx
    .select({ businessDate: schema.dayCloseRuns.businessDate, waivers: schema.dayCloseRuns.waivers })
    .from(schema.dayCloseRuns)
    .where(and(eq(schema.dayCloseRuns.propertyId, propertyId), eq(schema.dayCloseRuns.status, 'closed')))
    .orderBy(sql`${schema.dayCloseRuns.businessDate} DESC`)
    .limit(60);
  const waived = (w: unknown) => Object.values((w ?? {}) as Record<string, string>).filter((reason) => reason?.trim()).length;
  const latest = runs[0]?.businessDate;
  const last30Days = latest ? runs.filter((r) => r.businessDate > addDays(latest, -30)).reduce((n, r) => n + waived(r.waivers), 0) : 0;
  let consecutiveDays = 0;
  for (const run of runs) {
    if (!waived(run.waivers)) break;
    consecutiveDays++;
  }
  return { last30Days, consecutiveDays };
}

export async function getWaiverSummary(ctx: Ctx, propertyId: string): Promise<WaiverSummary> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => waiverSummaryTx(tx, ctx, propertyId));
}
