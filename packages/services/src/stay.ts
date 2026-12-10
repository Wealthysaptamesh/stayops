import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, businessDateFor, computeTax, maxDate, minDate, selectTaxRule, type TaxResult } from '@stayops/domain';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, forbidden, invalid, notFound } from './errors';
import { currencyOf, getFolioTx, issueInvoiceTx, lockFolio, postChargeTx, rebalanceAllocations } from './folio';
import { ensureTurnaroundTask, setRoomCondition } from './housekeeping';
import { ACCOUNTS } from './ledger';
import { releaseClaims } from './inventory/allocator';
import { loadProperty } from './property';
import { loadTaxRules } from './quotes';
import { bumpReservation, getReservationTx, lockReservation, type ReservationDetail } from './reservations';
import { audit, emit, rowsOf } from './support';

export interface CheckInInput {
  reservationId: string;
  expectedVersion: number;
  /** Whether the caller holds the check-in override permission. Decided by the API from verified grants. */
  canOverride: boolean;
  overrideReason?: string;
}

export async function checkIn(ctx: Ctx, input: CheckInInput): Promise<ReservationDetail> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservations.propertyId }).from(schema.reservations).where(eq(schema.reservations.id, input.reservationId));
    if (!peek) throw notFound('Reservation');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const r = await lockReservation(tx, input.reservationId, input.expectedVersion);
    if (r.status !== 'confirmed') throw invalid('invalid_state', `A ${r.status} reservation cannot be checked in`);
    if (r.allocationStatus !== 'allocated') throw conflict('not_allocated', 'This reservation has no secured room. Resolve the allocation exception first.');
    // Locked before reading the rooms, so the allocator cannot move this stay out from under the check-in.
    const items = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, r.id)).for('update');
    const detail = await getReservationTx(tx, ctx, r.id);
    for (const item of items) {
      if (item.checkIn > businessDate) throw conflict('too_early', `This stay arrives on ${item.checkIn}. Move the booking to check in today.`);
    }
    const rooms = detail.items.flatMap((i) => i.rooms);
    const occupied = rooms.length
      ? rowsOf<{ number: string }>(
          await tx.execute(sql`
            SELECT DISTINCT rm.number FROM assignment_segments s
            JOIN reservation_items i ON i.tenant_id = s.tenant_id AND i.id = s.item_id
            JOIN rooms rm ON rm.tenant_id = s.tenant_id AND rm.id = s.room_id
            WHERE s.tenant_id = ${ctx.tenantId}::uuid AND s.ended_at IS NULL AND i.status = 'checked_in'
              AND s.room_id = ANY(${sql.param(rooms.map((x) => x.id))}::uuid[]) AND i.reservation_id <> ${r.id}::uuid`),
        )
      : [];
    if (occupied.length) throw conflict('room_occupied', `Room ${occupied.map((o) => o.number).join(', ')} still has a guest in house. Check them out or move this stay.`);
    const notReady = rooms.filter((x) => x.condition !== 'ready');
    if (notReady.length) {
      const reason = input.overrideReason?.trim();
      if (reason && !input.canOverride) throw forbidden('A manager must approve checking in to a room that is not ready');
      if (!reason) throw conflict('room_not_ready', `Room ${notReady.map((x) => x.number).join(', ')} is not ready`, { rooms: notReady });
      await audit(tx, ctx, { propertyId: r.propertyId, action: 'reservation.check_in_override', entityType: 'reservation', entityId: r.id, summary: { rooms: notReady.map((x) => x.number) }, reason });
    }
    const now = ctx.clock.now();
    await tx
      .update(schema.reservationItems)
      .set({ status: 'checked_in', assignmentFixed: true, actualCheckInAt: now, version: sql`${schema.reservationItems.version} + 1` })
      .where(eq(schema.reservationItems.reservationId, r.id));
    const version = await bumpReservation(tx, r.id, { status: 'checked_in' });
    await recordCloseInput(tx, ctx, { propertyId: r.propertyId, businessDate, sourceType: 'reservation', sourceId: r.id });
    await emit(tx, ctx, { propertyId: r.propertyId, type: 'reservation.changed', aggregateId: r.id, aggregateVersion: version, payload: { status: 'checked_in' } });
    await audit(tx, ctx, { propertyId: r.propertyId, action: 'reservation.check_in', entityType: 'reservation', entityId: r.id, summary: { rooms: rooms.map((x) => x.number) } });
    return getReservationTx(tx, ctx, r.id);
  });
}

async function primaryFolioId(tx: Tx, reservationId: string): Promise<string> {
  const [folio] = await tx.select({ id: schema.folios.id }).from(schema.folios).where(eq(schema.folios.reservationId, reservationId)).orderBy(asc(schema.folios.createdAt)).limit(1);
  if (!folio) throw notFound('Folio');
  return folio.id;
}

/**
 * The one operation both checkout and day close use to post earned schedule lines. A logical charge posts once
 * however many times or in whichever order they run. `through` is exclusive.
 */
export async function ensureEarnedChargesPosted(tx: Tx, ctx: Ctx, itemId: string, through: string, businessDate: string): Promise<{ posted: number; amountMinor: number }> {
  const [owner] = await tx.select({ reservationId: schema.reservationItems.reservationId }).from(schema.reservationItems).where(eq(schema.reservationItems.id, itemId));
  // Everything is read after this lock. Checkout may have ended the stay while this waited, and a night it cancelled
  // must stay cancelled rather than landing on a final bill.
  const folio = await lockFolio(tx, await primaryFolioId(tx, owner?.reservationId as string));
  if (folio.status !== 'open') return { posted: 0, amountMinor: 0 };
  const [item] = await tx.select({ status: schema.reservationItems.status }).from(schema.reservationItems).where(eq(schema.reservationItems.id, itemId));
  if (item?.status !== 'checked_in') return { posted: 0, amountMinor: 0 };
  const lines = await tx
    .select()
    .from(schema.chargeScheduleLines)
    .where(and(eq(schema.chargeScheduleLines.itemId, itemId), eq(schema.chargeScheduleLines.status, 'scheduled'), lt(schema.chargeScheduleLines.serviceDate, through)))
    .orderBy(asc(schema.chargeScheduleLines.serviceDate));
  if (!lines.length) return { posted: 0, amountMinor: 0 };
  let posted = 0;
  let amountMinor = 0;
  for (const line of lines) {
    const chargeId = await postChargeTx(tx, ctx, {
      folio,
      chargeKey: `night:${itemId}:${line.serviceDate}:${line.componentId}`,
      kind: 'room',
      componentId: line.componentId,
      sourceLineId: line.id,
      itemId,
      description: `Room charge for ${line.serviceDate}`,
      serviceDate: line.serviceDate,
      businessDate,
      tax: line.taxSnapshot as TaxResult,
      revenueAccount: ACCOUNTS.roomRevenue,
    });
    if (chargeId) {
      posted++;
      amountMinor += line.grossMinor;
      await tx.update(schema.chargeScheduleLines).set({ status: 'posted', postedChargeId: chargeId }).where(eq(schema.chargeScheduleLines.id, line.id));
    } else {
      // Another run posted this identity first. Record that on the schedule without posting again.
      await tx.update(schema.chargeScheduleLines).set({ status: 'posted' }).where(eq(schema.chargeScheduleLines.id, line.id));
    }
  }
  if (posted) await rebalanceAllocations(tx, ctx, folio, businessDate);
  return { posted, amountMinor };
}

function resolveDeparture(item: { checkIn: string; checkOut: string }, property: { timezone: string; cutoverTime: string }, now: Date, requested?: string): string {
  const earliest = addDays(item.checkIn, 1);
  if (requested) {
    if (requested < earliest || requested > item.checkOut) throw invalid('invalid_dates', `Departure must be between ${earliest} and ${item.checkOut}`);
    return requested;
  }
  // Cutover-aware date, so a guest leaving at 07:30 before the audit has run still earns last night.
  return minDate(maxDate(earliest, businessDateFor(now, property.timezone, property.cutoverTime)), item.checkOut);
}

export interface CheckoutPreview {
  departure: string;
  unpostedMinor: number;
  chargesMinor: number;
  paymentsMinor: number;
  balanceDueMinor: number;
  cancelledNights: string[];
  payerType: string;
}

/** What checkout would do, without doing it. Nothing is posted. */
export async function checkoutPreview(ctx: Ctx, reservationId: string, departure?: string): Promise<CheckoutPreview> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [r] = await tx.select().from(schema.reservations).where(eq(schema.reservations.id, reservationId));
    if (!r) throw notFound('Reservation');
    const property = await loadProperty(tx, ctx, r.propertyId);
    const items = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, r.id));
    const view = await getFolioTx(tx, ctx, await primaryFolioId(tx, r.id));
    let unposted = 0;
    const cancelledNights: string[] = [];
    let resolved = '';
    for (const item of items) {
      const dep = resolveDeparture(item, property, ctx.clock.now(), departure);
      resolved = dep;
      const lines = await tx.select().from(schema.chargeScheduleLines).where(and(eq(schema.chargeScheduleLines.itemId, item.id), eq(schema.chargeScheduleLines.status, 'scheduled')));
      for (const line of lines) {
        if (line.serviceDate < dep) unposted += line.grossMinor;
        else cancelledNights.push(line.serviceDate);
      }
    }
    return { departure: resolved, unpostedMinor: unposted, chargesMinor: view.chargesMinor, paymentsMinor: view.paymentsMinor - view.refundsMinor, balanceDueMinor: view.balanceMinor + unposted, cancelledNights: cancelledNights.sort(), payerType: view.payerType };
  });
}

export interface CheckOutInput {
  reservationId: string;
  expectedVersion: number;
  /** `settled` needs a zero balance. `transfer_to_ar` leaves a company, agent or OTA receivable open. */
  disposition: 'settled' | 'transfer_to_ar';
  departure?: string;
  earlyDepartureCharge?: { netMinor: number; reason: string };
  /** The guest's GSTIN, for a business guest who claims input tax credit. Printed on the invoice. */
  buyerGstin?: string | null;
}

export async function checkOut(ctx: Ctx, input: CheckOutInput): Promise<ReservationDetail> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservations.propertyId }).from(schema.reservations).where(eq(schema.reservations.id, input.reservationId));
    if (!peek) throw notFound('Reservation');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const r = await lockReservation(tx, input.reservationId, input.expectedVersion);
    if (r.status !== 'checked_in') throw invalid('invalid_state', `A ${r.status} reservation cannot be checked out`);
    const property = await loadProperty(tx, ctx, r.propertyId);
    const folio = await lockFolio(tx, await primaryFolioId(tx, r.id));
    if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is already final');
    const now = ctx.clock.now();
    const items = await tx.select().from(schema.reservationItems).where(and(eq(schema.reservationItems.reservationId, r.id), eq(schema.reservationItems.status, 'checked_in')));
    const detail = await getReservationTx(tx, ctx, r.id);

    let feePosted = false;
    for (const item of items) {
      const departure = resolveDeparture(item, property, now, input.departure);
      await ensureEarnedChargesPosted(tx, ctx, item.id, departure, businessDate);

      // Future obligations end here. Posted history stays; any policy fee is a separate explicit charge.
      const unearned = await tx
        .update(schema.chargeScheduleLines)
        .set({ status: 'cancelled' })
        .where(and(eq(schema.chargeScheduleLines.itemId, item.id), eq(schema.chargeScheduleLines.status, 'scheduled')))
        .returning({ id: schema.chargeScheduleLines.id });
      // One fee for the checkout, entered once, however many rooms the booking has.
      if (departure < item.checkOut && input.earlyDepartureCharge && !feePosted) {
        feePosted = true;
        const { netMinor, reason } = input.earlyDepartureCharge;
        if (!Number.isInteger(netMinor) || netMinor <= 0) throw invalid('invalid_amount', 'The fee must be a positive whole number of paise');
        const rule = selectTaxRule(await loadTaxRules(tx, ctx, r.propertyId), 'room', departure, netMinor);
        if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for charges on ${departure}`);
        await postChargeTx(tx, ctx, {
          folio,
          chargeKey: `policy:early:${item.id}`,
          kind: 'policy',
          itemId: item.id,
          description: reason,
          serviceDate: departure,
          businessDate,
          tax: computeTax(netMinor, rule),
          revenueAccount: ACCOUNTS.policyRevenue,
        });
      }
      await releaseClaims(tx, ctx, r.propertyId, { type: 'reservation_item', id: item.id }, departure);
      await tx
        .update(schema.reservationItems)
        .set({ status: 'checked_out', actualCheckOutAt: now, actualDeparture: departure, version: sql`${schema.reservationItems.version} + 1` })
        .where(eq(schema.reservationItems.id, item.id));
      for (const room of detail.items.find((i) => i.id === item.id)?.rooms ?? []) {
        await setRoomCondition(tx, ctx, room.id, 'dirty');
        await ensureTurnaroundTask(tx, ctx, { propertyId: r.propertyId, roomId: room.id, sourceKey: `checkout:${item.id}:${room.id}` });
      }
      await emit(tx, ctx, { propertyId: r.propertyId, type: 'inventory.changed', aggregateId: item.id, payload: { from: departure, to: item.checkOut, productId: item.productId, unearnedNights: unearned.length } });
    }
    await rebalanceAllocations(tx, ctx, folio, businessDate);

    const view = await getFolioTx(tx, ctx, folio.id);
    // Money set aside for a pending refund is on its way back to the guest, so it does not pay this bill.
    if (input.disposition === 'settled' && view.balanceMinor + view.pendingRefundsMinor > 0) {
      const message = view.pendingRefundsMinor > 0 ? 'A refund is pending on this bill. Complete or cancel it, and collect any balance, before checkout' : 'Collect the balance before checkout';
      throw conflict('balance_due', message, { balanceMinor: view.balanceMinor, pendingRefundsMinor: view.pendingRefundsMinor, currency: view.currency });
    }
    if (input.disposition === 'settled' && view.balanceMinor < 0) {
      throw conflict('credit_due', 'Refund the credit balance before checkout', { balanceMinor: view.balanceMinor, currency: view.currency });
    }
    if (input.disposition === 'transfer_to_ar' && folio.payerType === 'guest') {
      throw invalid('invalid_disposition', 'A guest balance cannot be moved to receivable. Bill it to a company or agent.');
    }
    await issueInvoiceTx(tx, ctx, folio, businessDate, { buyerGstin: input.buyerGstin ?? null });
    await tx.update(schema.folios).set({ status: 'closed', version: sql`${schema.folios.version} + 1` }).where(eq(schema.folios.id, folio.id));
    const version = await bumpReservation(tx, r.id, { status: 'checked_out' });
    await recordCloseInput(tx, ctx, { propertyId: r.propertyId, businessDate, sourceType: 'reservation', sourceId: r.id });
    await emit(tx, ctx, { propertyId: r.propertyId, type: 'reservation.checked_out', aggregateId: r.id, aggregateVersion: version, payload: { items: items.map((i) => i.id) } });
    await audit(tx, ctx, { propertyId: r.propertyId, action: 'reservation.check_out', entityType: 'reservation', entityId: r.id, summary: { disposition: input.disposition, balanceMinor: view.balanceMinor } });
    return getReservationTx(tx, ctx, r.id);
  });
}

/** Staff-visible explanation of what an item would earn at a date, used in the checkout screen. */
export async function scheduledAmount(tx: Tx, itemIds: readonly string[], through: string): Promise<number> {
  if (!itemIds.length) return 0;
  const rows = await tx
    .select({ gross: schema.chargeScheduleLines.grossMinor })
    .from(schema.chargeScheduleLines)
    .where(and(inArray(schema.chargeScheduleLines.itemId, [...itemIds]), eq(schema.chargeScheduleLines.status, 'scheduled'), lt(schema.chargeScheduleLines.serviceDate, through)));
  return rows.reduce((s, r) => s + r.gross, 0);
}

export { currencyOf };
