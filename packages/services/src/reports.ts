import { schema, withTenant } from '@stayops/db';
import { diffDays, roundHalfUpDiv } from '@stayops/domain';
import { eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { invalid } from './errors';
import { ACCOUNTS } from './ledger';
import { loadProperty } from './property';
import { rowsOf } from './support';

/** Published with every report, so a number always carries what it means. */
export const METRIC_DEFINITIONS = {
  availableRoomNights: 'Physical room nights minus approved out-of-order nights. Sold rooms and virtual listings are not subtracted.',
  occupiedRoomNights: 'Physical room nights actually occupied. A whole-property stay counts every room it uses.',
  occupancy: 'Occupied room nights divided by available room nights. N/A when none were available.',
  adr: 'Recognized net room revenue, excluding tax and add-ons, divided by occupied room nights.',
  revpar: 'Recognized net room revenue divided by available room nights.',
  bookedRevenue: 'Net value of reservations by the date they were booked, excluding later cancellations. Not earned revenue.',
  recognizedRevenue: 'Net charges posted to the ledger, by the date the stay happened.',
  collections: 'Money actually received, less completed refunds. A channel settlement counts what reached the bank, after its commission.',
  expenses: 'Everything posted to expense accounts in the period: approved expenses, service bills, channel commissions, cash payouts and differences.',
  operationalProfit: 'Recognized revenue less expenses. Not statutory profit.',
} as const;

const PROFIT_COVERAGE =
  'Operational view only. Excludes depreciation, payroll and accruals not entered as expenses, so this is not statutory profit. Goods bought for stock stay in stock and are not counted as used here.';

export interface SalesReport {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  generatedAt: Date;
  asOfBusinessDate: string;
  definitions: typeof METRIC_DEFINITIONS;
  bookedRevenueNetMinor: number;
  cancelledBookedNetMinor: number;
  reservationsBooked: number;
  reservationsCancelled: number;
  reservationsNoShow: number;
  cancellationRateBp: number | null;
  noShowRateBp: number | null;
  recognizedRoomRevenueNetMinor: number;
  recognizedAddonRevenueNetMinor: number;
  recognizedPolicyRevenueNetMinor: number;
  taxCollectedMinor: number;
  collectionsByMethod: Record<string, number>;
  refundsMinor: number;
  collectionsNetMinor: number;
  availableRoomNights: number;
  occupiedRoomNights: number;
  occupancyBp: number | null;
  adrMinor: number | null;
  revparMinor: number | null;
  channelMix: Array<{ source: string; reservations: number; bookedNetMinor: number; roomNights: number }>;
  expensesMinor: number;
  commissionsMinor: number;
  operationalProfitMinor: number;
  profitCoverageNote: string;
  receivableOutstandingMinor: number;
  payableOutstandingMinor: number;
  daily: Array<{ date: string; available: number; occupied: number; roomRevenueMinor: number; collectionsMinor: number }>;
  /** Channels do not report impressions here. Missing data stays missing; it is never shown as zero. */
  otaImpressions: null;
}

const MAX_REPORT_DAYS = 400;

export async function salesReport(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<SalesReport> {
  const days = diffDays(input.from, input.to);
  if (days <= 0) throw invalid('invalid_dates', 'The end date must be after the start date');
  if (days > MAX_REPORT_DAYS) throw invalid('range_too_large', `Choose at most ${MAX_REPORT_DAYS} days`);
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const property = await loadProperty(tx, ctx, input.propertyId);
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const open = state?.businessDate as string;
    const tid = ctx.tenantId;
    const pid = input.propertyId;
    const { from, to } = input;
    const one = async <T>(q: ReturnType<typeof sql>) => rowsOf<T>(await tx.execute(q))[0] as T;

    const booked = await one<{ active: number; cancelled_value: number; total: number; cancelled: number; no_show: number }>(sql`
      SELECT
        COALESCE(SUM(s.net) FILTER (WHERE r.status NOT IN ('cancelled', 'no_show')), 0) AS active,
        COALESCE(SUM(s.all_net) FILTER (WHERE r.status IN ('cancelled', 'no_show')), 0) AS cancelled_value,
        count(*) AS total,
        count(*) FILTER (WHERE r.status = 'cancelled') AS cancelled,
        count(*) FILTER (WHERE r.status = 'no_show') AS no_show
      FROM reservations r
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(l.net_minor) FILTER (WHERE l.status <> 'cancelled'), 0) AS net, COALESCE(SUM(l.net_minor), 0) AS all_net
        FROM reservation_items i JOIN charge_schedule_lines l ON l.tenant_id = i.tenant_id AND l.item_id = i.id
        WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id
      ) s ON true
      WHERE r.tenant_id = ${tid}::uuid AND r.property_id = ${pid}::uuid AND r.booked_business_date >= ${from}::date AND r.booked_business_date < ${to}::date`);

    const revenue = await one<{ room: number; addon: number; policy: number; tax: number }>(sql`
      SELECT
        COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'room'), 0) AS room,
        COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'addon'), 0) AS addon,
        COALESCE(SUM(net_minor) FILTER (WHERE COALESCE(component_id, kind) = 'policy'), 0) AS policy,
        COALESCE(SUM(tax_minor), 0) AS tax
      FROM folio_charges WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND service_date >= ${from}::date AND service_date < ${to}::date`);

    // A settlement's matched bills include what the channel kept. Only what reached the bank counts as collected.
    const methods = rowsOf<{ method: string; amount: number }>(
      await tx.execute(sql`SELECT method, SUM(amount) AS amount FROM (
          SELECT method, amount_minor AS amount FROM payments WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date >= ${from}::date AND business_date < ${to}::date AND method NOT IN ('ota_collected', 'company_credit')
          UNION ALL
          SELECT 'settlement', received_minor FROM settlements WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date >= ${from}::date AND business_date < ${to}::date
        ) m GROUP BY method ORDER BY method`),
    );
    const refunds = await one<{ amount: number }>(sql`SELECT COALESCE(SUM(amount_minor), 0) AS amount FROM refunds WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND status = 'completed' AND business_date >= ${from}::date AND business_date < ${to}::date`);

    const daily = rowsOf<{ date: string; available: number; occupied: number; revenue: number; collections: number }>(
      await tx.execute(sql`
        SELECT d::date AS date,
          (SELECT count(*) FROM rooms WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND active)
            - (SELECT count(*) FROM room_night_claims WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND stay_date = d::date AND owner_type = 'maintenance') AS available,
          (SELECT count(*) FROM room_night_claims c JOIN reservation_items i ON i.tenant_id = c.tenant_id AND i.id = c.owner_id
            WHERE c.tenant_id = ${tid}::uuid AND c.property_id = ${pid}::uuid AND c.stay_date = d::date AND c.owner_type = 'reservation_item'
              AND i.status IN ('checked_in', 'checked_out') AND c.stay_date <= ${open}::date) AS occupied,
          (SELECT COALESCE(SUM(net_minor), 0) FROM folio_charges WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND COALESCE(component_id, kind) = 'room' AND service_date = d::date) AS revenue,
          (SELECT COALESCE(SUM(amount_minor), 0) FROM payments WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = d::date AND method NOT IN ('ota_collected', 'company_credit'))
            + (SELECT COALESCE(SUM(received_minor), 0) FROM settlements WHERE tenant_id = ${tid}::uuid AND property_id = ${pid}::uuid AND business_date = d::date) AS collections
        FROM generate_series(${from}::date, (${to}::date - 1)::date, interval '1 day') AS d ORDER BY d`),
    );
    const availableRoomNights = daily.reduce((s, x) => s + x.available, 0);
    const occupiedRoomNights = daily.reduce((s, x) => s + x.occupied, 0);

    const channels = rowsOf<{ source: string; reservations: number; net: number; nights: number }>(
      await tx.execute(sql`
        SELECT r.source, count(*) AS reservations, COALESCE(SUM(s.net), 0) AS net, COALESCE(SUM(s.nights), 0) AS nights
        FROM reservations r
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(l.net_minor), 0) AS net, count(*) AS nights
          FROM reservation_items i JOIN charge_schedule_lines l ON l.tenant_id = i.tenant_id AND l.item_id = i.id AND l.status <> 'cancelled'
          WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id
        ) s ON true
        WHERE r.tenant_id = ${tid}::uuid AND r.property_id = ${pid}::uuid AND r.booked_business_date >= ${from}::date AND r.booked_business_date < ${to}::date
          AND r.status NOT IN ('cancelled', 'no_show')
        GROUP BY r.source ORDER BY net DESC`),
    );

    // From the ledger, so every route to an expense counts and a stock purchase does not.
    const expenses = await one<{ amount: number; commissions: number }>(sql`
      SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS amount,
             COALESCE(SUM(l.debit_minor - l.credit_minor) FILTER (WHERE a.code = ${ACCOUNTS.otaCommission}), 0) AS commissions
      FROM journal_lines l JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
      JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = ${tid}::uuid AND e.property_id = ${pid}::uuid AND a.type = 'expense' AND e.service_date >= ${from}::date AND e.service_date < ${to}::date`);

    const outstanding = await one<{ receivable: number; payable: number }>(sql`
      SELECT
        COALESCE(SUM(l.debit_minor - l.credit_minor) FILTER (WHERE a.code IN ('1100', '1110', '1120')), 0) AS receivable,
        COALESCE(SUM(l.credit_minor - l.debit_minor) FILTER (WHERE a.code = '2000'), 0) AS payable
      FROM journal_lines l JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
      JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = ${tid}::uuid AND e.property_id = ${pid}::uuid AND e.business_date < ${to}::date`);

    const paid = methods.reduce((s, m) => s + m.amount, 0);
    const recognized = revenue.room + revenue.addon + revenue.policy;
    const rate = (part: number, whole: number) => (whole > 0 ? roundHalfUpDiv(part * 10_000, whole) : null);

    return {
      from,
      to,
      timezone: property.timezone,
      currency: property.currency,
      generatedAt: ctx.clock.now(),
      asOfBusinessDate: open,
      definitions: METRIC_DEFINITIONS,
      bookedRevenueNetMinor: booked.active,
      cancelledBookedNetMinor: booked.cancelled_value,
      reservationsBooked: booked.total,
      reservationsCancelled: booked.cancelled,
      reservationsNoShow: booked.no_show,
      cancellationRateBp: rate(booked.cancelled, booked.total),
      noShowRateBp: rate(booked.no_show, booked.total),
      recognizedRoomRevenueNetMinor: revenue.room,
      recognizedAddonRevenueNetMinor: revenue.addon,
      recognizedPolicyRevenueNetMinor: revenue.policy,
      taxCollectedMinor: revenue.tax,
      collectionsByMethod: Object.fromEntries(methods.map((m) => [m.method, m.amount])),
      refundsMinor: refunds.amount,
      collectionsNetMinor: paid - refunds.amount,
      availableRoomNights,
      occupiedRoomNights,
      occupancyBp: rate(occupiedRoomNights, availableRoomNights),
      adrMinor: occupiedRoomNights > 0 ? roundHalfUpDiv(revenue.room, occupiedRoomNights) : null,
      revparMinor: availableRoomNights > 0 ? roundHalfUpDiv(revenue.room, availableRoomNights) : null,
      channelMix: channels.map((c) => ({ source: c.source, reservations: c.reservations, bookedNetMinor: c.net, roomNights: c.nights })),
      expensesMinor: expenses.amount,
      commissionsMinor: expenses.commissions,
      operationalProfitMinor: recognized - expenses.amount,
      profitCoverageNote: PROFIT_COVERAGE,
      receivableOutstandingMinor: outstanding.receivable,
      payableOutstandingMinor: outstanding.payable,
      daily: daily.map((x) => ({ date: String(x.date).slice(0, 10), available: x.available, occupied: x.occupied, roomRevenueMinor: x.revenue, collectionsMinor: x.collections })),
      otaImpressions: null,
    };
  });
}
