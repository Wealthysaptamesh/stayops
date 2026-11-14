import { randomBytes } from 'node:crypto';
import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, eachNight, type BookingSource, type PayerType, type ReservationStatus } from '@stayops/domain';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, invalid, notFound } from './errors';
import { ensureTurnaroundTask, setRoomCondition } from './housekeeping';
import { allocate, loadProduct, releaseClaims, transferClaims } from './inventory/allocator';
import { assertNotEntireOnly } from './inventory/linked';
import { priceStay, type PricedNight } from './quotes';
import { audit, emit, idempotent, rowsOf } from './support';

export interface ItemInput {
  productId: string;
  ratePlanId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** A specific room. Treated as guest-promised unless fixedAssignment is false. */
  roomId?: string;
  fixedAssignment?: boolean;
  /** A price a night set by hand, in paise before tax, instead of the rate card. See priceStay. */
  nightlyRateMinor?: number;
}

export interface CreateReservationInput {
  propertyId: string;
  source: BookingSource;
  guest: { fullName: string; phone?: string; email?: string };
  payerType?: PayerType;
  companyId?: string;
  leadSource?: string;
  notes?: string;
  status?: 'held' | 'confirmed';
  items: ItemInput[];
  fromHold?: { holdId: string; quoteId: string };
  externalRef?: string;
  connectionId?: string;
  sourceRevision?: number;
  idempotencyKey: string;
}

export interface CreatedReservation {
  reservationId: string;
  code: string;
  status: ReservationStatus;
  version: number;
  totalMinor: number;
  itemIds: string[];
  folioId: string;
}

function reservationCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  return 'SO-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** Writes the immutable nightly price snapshot. Later rate changes never touch these rows. */
export async function insertScheduleLines(tx: Tx, ctx: Ctx, propertyId: string, itemId: string, nights: readonly PricedNight[]): Promise<void> {
  if (!nights.length) return;
  await tx.insert(schema.chargeScheduleLines).values(
    nights.map((n) => ({
      tenantId: ctx.tenantId,
      propertyId,
      itemId,
      serviceDate: n.stayDate,
      baseMinor: n.baseMinor,
      supplementMinor: n.supplementMinor,
      netMinor: n.netMinor,
      taxMinor: n.taxMinor,
      grossMinor: n.grossMinor,
      taxSnapshot: n.tax,
    })),
  );
}

async function recordStayInput(tx: Tx, ctx: Ctx, propertyId: string, businessDate: string, sourceId: string, from: string, to: string): Promise<void> {
  // A stay touching the open date, or one that was arriving or departing on it, changes what close must see.
  if (from <= businessDate && businessDate <= to) {
    await recordCloseInput(tx, ctx, { propertyId, businessDate, sourceType: 'reservation_item', sourceId });
  }
}

export interface CreateOptions {
  /** False records a confirmed external reservation with no physical claim. It must carry an open exception. */
  allocateInventory?: boolean;
  /** Contractual nightly price from a source, instead of current rates. */
  pricedNights?: PricedNight[];
  allocationStatus?: 'allocated' | 'unallocated';
  /** Already promised somewhere else, so sales restrictions do not apply to it. */
  existingCommitment?: boolean;
}

export async function createReservationTx(tx: Tx, ctx: Ctx, input: CreateReservationInput, opts: CreateOptions = {}): Promise<CreatedReservation> {
  const { businessDate } = await closeFence(tx, ctx, input.propertyId);
  const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, input.propertyId));
  if (!property) throw notFound('Property');
  if (!input.fromHold && !input.items.length) throw invalid('no_items', 'A reservation needs at least one room');
  // A bill on account must have someone to owe it, or checkout could close with nothing collected and nobody to chase.
  if ((input.payerType === 'company' || input.payerType === 'agent') && !input.companyId) throw invalid('company_required', 'Choose the company or agent paying for this stay');
  if (input.payerType === 'ota' && !input.connectionId) throw invalid('ota_requires_channel', 'Only a booking from a connected channel can be billed to that channel');

  let items = input.items;
  let quoted: PricedNight[] | undefined;
  if (input.fromHold) {
    const [quote] = await tx.select().from(schema.quotes).where(eq(schema.quotes.id, input.fromHold.quoteId));
    if (!quote) throw notFound('Quote');
    quoted = quote.breakdown as PricedNight[];
    items = [{ productId: quote.productId, ratePlanId: quote.ratePlanId, checkIn: quote.checkIn, checkOut: quote.checkOut, adults: quote.adults, children: quote.children }];
  }

  const [guest] = await tx
    .insert(schema.guests)
    .values({ tenantId: ctx.tenantId, fullName: input.guest.fullName, phone: input.guest.phone, email: input.guest.email })
    .returning({ id: schema.guests.id });
  const status = input.status ?? 'confirmed';
  const payerType = input.payerType ?? 'guest';
  const code = reservationCode();
  const [reservation] = await tx
    .insert(schema.reservations)
    .values({
      tenantId: ctx.tenantId,
      propertyId: input.propertyId,
      code,
      status,
      allocationStatus: opts.allocationStatus ?? 'allocated',
      source: input.source,
      leadSource: input.leadSource,
      externalRef: input.externalRef,
      connectionId: input.connectionId,
      sourceRevision: input.sourceRevision,
      guestId: guest?.id as string,
      payerType,
      companyId: input.companyId,
      notes: input.notes ?? '',
      currency: property.currency,
      bookedAt: ctx.clock.now(),
      bookedBusinessDate: businessDate,
      createdBy: ctx.actor,
    })
    .returning({ id: schema.reservations.id });
  const reservationId = reservation?.id as string;

  const itemIds: string[] = [];
  let totalMinor = 0;
  for (const item of items) {
    // A product or plan from another hotel would claim its rooms while reading this hotel's availability.
    const [ownedProduct] = await tx.select({ id: schema.sellableProducts.id }).from(schema.sellableProducts).where(and(eq(schema.sellableProducts.id, item.productId), eq(schema.sellableProducts.propertyId, input.propertyId)));
    if (!ownedProduct) throw notFound('Product');
    const [ownedPlan] = await tx.select({ id: schema.ratePlans.id }).from(schema.ratePlans).where(and(eq(schema.ratePlans.id, item.ratePlanId), eq(schema.ratePlans.propertyId, input.propertyId)));
    if (!ownedPlan) throw notFound('Rate plan');
    const product = await loadProduct(tx, ctx, item.productId);
    if (item.checkOut <= item.checkIn) throw invalid('invalid_dates', 'Check-out must be after check-in');
    // Only a new sale can be refused. A channel booking, a paid hold, a group pickup and an import are already promised.
    if (!input.connectionId && !input.fromHold && opts.allocateInventory !== false && !opts.existingCommitment) await assertNotEntireOnly(tx, ctx, input.propertyId, item.productId, item.checkIn, item.checkOut);
    // Only a real channel event may record a stay already under way. Choosing "OTA" at the desk is not one.
    if (item.checkIn < businessDate && !input.connectionId) throw invalid('invalid_dates', 'Check-in cannot be before the open business date');
    const nights = opts.pricedNights ?? quoted ?? (await priceStay(tx, ctx, { propertyId: input.propertyId, product, ...item }));
    const fixed = product.kind !== 'room_type' || (item.roomId ? item.fixedAssignment !== false : item.fixedAssignment === true);
    const [row] = await tx
      .insert(schema.reservationItems)
      .values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        reservationId,
        productId: item.productId,
        roomTypeId: product.roomTypeId,
        ratePlanId: item.ratePlanId,
        checkIn: item.checkIn,
        checkOut: item.checkOut,
        adults: item.adults,
        children: item.children,
        status,
        assignmentFixed: fixed,
      })
      .returning({ id: schema.reservationItems.id });
    const itemId = row?.id as string;
    itemIds.push(itemId);

    if (opts.allocateInventory !== false) {
      const roomIds = input.fromHold
        ? await transferClaims(tx, ctx, input.propertyId, { type: 'hold', id: input.fromHold.holdId }, { type: 'reservation_item', id: itemId })
        : await allocate(tx, ctx, { propertyId: input.propertyId, product, from: item.checkIn, to: item.checkOut, owner: { type: 'reservation_item', id: itemId }, preferredRoomId: item.roomId });
      await tx.insert(schema.assignmentSegments).values(
        roomIds.map((roomId) => ({ tenantId: ctx.tenantId, propertyId: input.propertyId, itemId, roomId, fromDate: item.checkIn, toDate: item.checkOut })),
      );
    }
    await insertScheduleLines(tx, ctx, input.propertyId, itemId, nights);
    totalMinor += nights.reduce((s, n) => s + n.grossMinor, 0);
    await recordStayInput(tx, ctx, input.propertyId, businessDate, itemId, item.checkIn, item.checkOut);
    await emit(tx, ctx, { propertyId: input.propertyId, type: 'inventory.changed', aggregateId: itemId, payload: { from: item.checkIn, to: item.checkOut, productId: item.productId } });
  }

  if (input.fromHold) {
    await tx.update(schema.inventoryHolds).set({ status: 'consumed' }).where(eq(schema.inventoryHolds.id, input.fromHold.holdId));
  }
  await tx.update(schema.reservations).set({ bookedTotalMinor: totalMinor }).where(eq(schema.reservations.id, reservationId));

  const [folio] = await tx
    .insert(schema.folios)
    .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, reservationId, payerType, companyId: input.companyId, label: payerType === 'guest' ? 'Guest' : 'Billing' })
    .returning({ id: schema.folios.id });

  await emit(tx, ctx, { propertyId: input.propertyId, type: 'reservation.confirmed', aggregateId: reservationId, payload: { code, source: input.source } });
  // A price set by hand is a pricing decision made at the desk, so the audit log says so.
  const customNightlyRatesMinor = items.flatMap((i) => (i.nightlyRateMinor === undefined ? [] : [i.nightlyRateMinor]));
  await audit(tx, ctx, { propertyId: input.propertyId, action: 'reservation.create', entityType: 'reservation', entityId: reservationId, summary: { code, source: input.source, totalMinor, ...(customNightlyRatesMinor.length ? { customNightlyRatesMinor } : {}) } });
  return { reservationId, code, status, version: 1, totalMinor, itemIds, folioId: folio?.id as string };
}

export async function createReservation(ctx: Ctx, input: CreateReservationInput): Promise<CreatedReservation> {
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'reservation.create', idempotencyKey, body, () => createReservationTx(tx, ctx, input)),
  );
}

export interface ReservationDetail {
  id: string;
  code: string;
  propertyId: string;
  status: ReservationStatus;
  allocationStatus: string;
  source: BookingSource;
  leadSource: string | null;
  externalRef: string | null;
  payerType: PayerType;
  companyId: string | null;
  companyName: string | null;
  notes: string;
  currency: string;
  bookedTotalMinor: number;
  version: number;
  guest: { id: string; fullName: string; phone: string | null; email: string | null };
  folioIds: string[];
  items: Array<{
    id: string;
    status: ReservationStatus;
    version: number;
    productId: string;
    productName: string;
    productKind: string;
    roomTypeId: string | null;
    ratePlanId: string;
    checkIn: string;
    checkOut: string;
    requestedCheckIn: string | null;
    requestedCheckOut: string | null;
    adults: number;
    children: number;
    assignmentFixed: boolean;
    rooms: Array<{ id: string; number: string; condition: string }>;
    schedule: Array<{ serviceDate: string; componentId: string; baseMinor: number; supplementMinor: number; netMinor: number; taxMinor: number; grossMinor: number; status: string }>;
  }>;
}

export async function getReservationTx(tx: Tx, ctx: Ctx, reservationId: string): Promise<ReservationDetail> {
  const [r] = await tx.select().from(schema.reservations).where(eq(schema.reservations.id, reservationId));
  if (!r) throw notFound('Reservation');
  const [guest] = await tx.select().from(schema.guests).where(eq(schema.guests.id, r.guestId));
  const companyName = r.companyId
    ? ((await tx.select({ name: schema.companies.name }).from(schema.companies).where(eq(schema.companies.id, r.companyId)))[0]?.name ?? null)
    : null;
  const items = await tx
    .select({ item: schema.reservationItems, productName: schema.sellableProducts.name, productKind: schema.sellableProducts.kind })
    .from(schema.reservationItems)
    .innerJoin(schema.sellableProducts, eq(schema.sellableProducts.id, schema.reservationItems.productId))
    .where(eq(schema.reservationItems.reservationId, reservationId))
    .orderBy(asc(schema.reservationItems.checkIn));
  const itemIds = items.map((i) => i.item.id);
  const schedule = itemIds.length
    ? await tx.select().from(schema.chargeScheduleLines).where(inArray(schema.chargeScheduleLines.itemId, itemIds)).orderBy(asc(schema.chargeScheduleLines.serviceDate))
    : [];
  const rooms = itemIds.length
    ? await tx
        .selectDistinct({ itemId: schema.assignmentSegments.itemId, id: schema.rooms.id, number: schema.rooms.number, condition: schema.rooms.condition })
        .from(schema.assignmentSegments)
        .innerJoin(schema.rooms, eq(schema.rooms.id, schema.assignmentSegments.roomId))
        .where(and(inArray(schema.assignmentSegments.itemId, itemIds), sql`${schema.assignmentSegments.endedAt} IS NULL`))
        .orderBy(asc(schema.rooms.number))
    : [];
  const folios = await tx.select({ id: schema.folios.id }).from(schema.folios).where(eq(schema.folios.reservationId, reservationId));
  return {
    id: r.id,
    code: r.code,
    propertyId: r.propertyId,
    status: r.status,
    allocationStatus: r.allocationStatus,
    source: r.source,
    leadSource: r.leadSource,
    externalRef: r.externalRef,
    payerType: r.payerType,
    companyId: r.companyId,
    companyName,
    notes: r.notes,
    currency: r.currency,
    bookedTotalMinor: r.bookedTotalMinor,
    version: r.version,
    guest: { id: guest?.id as string, fullName: guest?.fullName as string, phone: guest?.phone ?? null, email: guest?.email ?? null },
    folioIds: folios.map((f) => f.id),
    items: items.map(({ item, productName, productKind }) => ({
      id: item.id,
      status: item.status,
      version: item.version,
      productId: item.productId,
      productName,
      productKind,
      roomTypeId: item.roomTypeId,
      ratePlanId: item.ratePlanId,
      checkIn: item.checkIn,
      checkOut: item.checkOut,
      requestedCheckIn: item.requestedCheckIn,
      requestedCheckOut: item.requestedCheckOut,
      adults: item.adults,
      children: item.children,
      assignmentFixed: item.assignmentFixed,
      rooms: rooms.filter((x) => x.itemId === item.id).map((x) => ({ id: x.id, number: x.number, condition: x.condition })),
      schedule: schedule
        .filter((s) => s.itemId === item.id)
        .map((s) => ({ serviceDate: s.serviceDate, componentId: s.componentId, baseMinor: s.baseMinor, supplementMinor: s.supplementMinor, netMinor: s.netMinor, taxMinor: s.taxMinor, grossMinor: s.grossMinor, status: s.status })),
    })),
  };
}

export async function listReservationsByRef(ctx: Ctx, propertyId: string, externalRef: string): Promise<Array<{ id: string; code: string }>> {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx.select({ id: schema.reservations.id, code: schema.reservations.code }).from(schema.reservations).where(and(eq(schema.reservations.propertyId, propertyId), eq(schema.reservations.externalRef, externalRef))),
  );
}

export async function getReservation(ctx: Ctx, reservationId: string): Promise<ReservationDetail> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => getReservationTx(tx, ctx, reservationId));
}

/** Locks a reservation row and checks the caller saw its current version. */
export async function lockReservation(tx: Tx, reservationId: string, expectedVersion?: number) {
  const [r] = await tx.select().from(schema.reservations).where(eq(schema.reservations.id, reservationId)).for('update');
  if (!r) throw notFound('Reservation');
  if (expectedVersion !== undefined && r.version !== expectedVersion) {
    throw conflict('version_conflict', 'This reservation was changed by someone else. Reload to see the latest.');
  }
  return r;
}

export async function bumpReservation(tx: Tx, reservationId: string, set: Partial<typeof schema.reservations.$inferInsert> = {}): Promise<number> {
  const [row] = await tx
    .update(schema.reservations)
    .set({ ...set, version: sql`${schema.reservations.version} + 1` })
    .where(eq(schema.reservations.id, reservationId))
    .returning({ version: schema.reservations.version });
  return row?.version as number;
}

export interface MoveInput {
  itemId: string;
  expectedVersion: number;
  checkIn?: string;
  checkOut?: string;
  roomId?: string;
  fixedAssignment?: boolean;
}

type ItemRow = typeof schema.reservationItems.$inferSelect;

export interface StayChange {
  item: ItemRow;
  businessDate: string;
  checkIn: string;
  checkOut: string;
  roomId?: string;
  fixedAssignment?: boolean;
  /** Contractual price for newly added nights. Without it they price from current rates. */
  pricedNights?: PricedNight[];
  /** The source restated its price, so nights kept but not yet posted take it as well. */
  repriceKept?: boolean;
  /** A source can change what was sold, not only when. */
  productId?: string;
  ratePlanId?: string;
}

/** Replaces the price of nights not yet posted. Posted nights are history and change only through an adjustment. */
export async function repriceScheduled(tx: Tx, itemId: string, nights: readonly PricedNight[]): Promise<void> {
  const lines = await tx.select().from(schema.chargeScheduleLines).where(and(eq(schema.chargeScheduleLines.itemId, itemId), eq(schema.chargeScheduleLines.status, 'scheduled')));
  for (const line of lines) {
    const night = nights.find((n) => n.stayDate === line.serviceDate);
    if (!night || night.netMinor === line.netMinor) continue;
    await tx
      .update(schema.chargeScheduleLines)
      .set({ baseMinor: night.baseMinor, supplementMinor: night.supplementMinor, netMinor: night.netMinor, taxMinor: night.taxMinor, grossMinor: night.grossMinor, taxSnapshot: night.tax, scheduleVersion: line.scheduleVersion + 1 })
      .where(eq(schema.chargeScheduleLines.id, line.id));
  }
}

/** The booked total follows the nights the stay still has. */
export async function refreshBookedTotal(tx: Tx, reservationId: string): Promise<void> {
  await tx.execute(sql`UPDATE reservations r SET booked_total_minor = (
      SELECT COALESCE(SUM(l.gross_minor), 0) FROM reservation_items i
      JOIN charge_schedule_lines l ON l.tenant_id = i.tenant_id AND l.item_id = i.id
      WHERE i.tenant_id = r.tenant_id AND i.reservation_id = r.id AND l.status <> 'cancelled')
    WHERE r.id = ${reservationId}::uuid`);
}

/**
 * Old and new claims change in one transaction, so a failure anywhere leaves the original stay intact.
 * Shared by front-desk moves and OTA amendments so both obey the same allocation and pricing rules.
 */
export async function changeStayTx(tx: Tx, ctx: Ctx, change: StayChange): Promise<{ roomIds: string[]; previousRoomIds: string[] }> {
  const { item, businessDate, checkIn, checkOut } = change;
  const checkedIn = item.status === 'checked_in';
  if (checkOut <= checkIn) throw invalid('invalid_dates', 'Check-out must be after check-in');
  if (checkedIn && checkIn !== item.checkIn) throw invalid('invalid_dates', 'The arrival date of a checked-in stay cannot change');

  const productId = change.productId ?? item.productId;
  const ratePlanId = change.ratePlanId ?? item.ratePlanId;
  const product = await loadProduct(tx, ctx, productId);
  const existingLines = await tx.select().from(schema.chargeScheduleLines).where(eq(schema.chargeScheduleLines.itemId, item.id));
  const nights = new Set(eachNight(checkIn, checkOut));
  if (existingLines.some((l) => l.status === 'posted' && !nights.has(l.serviceDate))) {
    throw invalid('posted_night_removed', 'A posted night cannot be removed by a move. Post an adjustment instead.');
  }

  if (checkedIn && checkOut < businessDate) throw invalid('invalid_dates', 'A guest in house cannot leave before the open business date');

  // For a checked-in stay only tonight onward moves; nights already slept keep their room history.
  const moveFrom = checkedIn ? (businessDate > checkIn ? businessDate : checkIn) : checkIn;
  // From the assignment, not the released claims: on a departure day there are no claims left to release.
  const currentRooms = (await tx.select({ roomId: schema.assignmentSegments.roomId }).from(schema.assignmentSegments).where(and(eq(schema.assignmentSegments.itemId, item.id), sql`${schema.assignmentSegments.endedAt} IS NULL`))).map((s) => s.roomId);
  const previous = await releaseClaims(tx, ctx, item.propertyId, { type: 'reservation_item', id: item.id }, checkedIn ? moveFrom : undefined);

  let roomIds: string[];
  if (checkOut <= moveFrom) {
    // Leaving today: no nights remain to claim, and the guest is still in the room until they check out.
    roomIds = [...new Set(currentRooms)];
    await tx.update(schema.assignmentSegments).set({ toDate: checkOut }).where(and(eq(schema.assignmentSegments.itemId, item.id), sql`${schema.assignmentSegments.endedAt} IS NULL`));
  } else {
    const keepRoom = productId === item.productId && product.kind === 'room_type' && new Set(currentRooms).size === 1 ? currentRooms[0] : undefined;
    // Only a flexible stay that has not arrived may land somewhere else. TRD 5.2: never move these automatically.
    const mustKeep = Boolean(change.roomId) || checkedIn || item.assignmentFixed;
    roomIds = await allocateWithFallback(tx, ctx, item.propertyId, product, moveFrom, checkOut, item.id, change.roomId ?? keepRoom, mustKeep);
    await tx.update(schema.assignmentSegments).set({ endedAt: ctx.clock.now() }).where(and(eq(schema.assignmentSegments.itemId, item.id), sql`${schema.assignmentSegments.endedAt} IS NULL`));
    await tx.insert(schema.assignmentSegments).values(roomIds.map((roomId) => ({ tenantId: ctx.tenantId, propertyId: item.propertyId, itemId: item.id, roomId, fromDate: moveFrom, toDate: checkOut })));
    if (checkedIn) {
      for (const vacated of new Set(currentRooms.filter((r) => !roomIds.includes(r)))) {
        await setRoomCondition(tx, ctx, vacated, 'dirty');
        await ensureTurnaroundTask(tx, ctx, { propertyId: item.propertyId, roomId: vacated, sourceKey: `move:${item.id}:${vacated}:${item.version}` });
      }
    }
  }

  // Existing nights keep their booked price. Only nights newly added take a new price.
  const keptDates = new Set(existingLines.filter((l) => nights.has(l.serviceDate) && l.status !== 'cancelled').map((l) => l.serviceDate));
  const added = [...nights].filter((n) => !keptDates.has(n));
  if (added.length) {
    const priced =
      change.pricedNights?.filter((n) => added.includes(n.stayDate)) ??
      (await priceStay(tx, ctx, { propertyId: item.propertyId, product, ratePlanId, checkIn, checkOut, adults: item.adults, children: item.children, nights: added }));
    const cancelledAgain = existingLines.filter((l) => added.includes(l.serviceDate));
    if (cancelledAgain.length) await tx.delete(schema.chargeScheduleLines).where(inArray(schema.chargeScheduleLines.id, cancelledAgain.map((l) => l.id)));
    await insertScheduleLines(tx, ctx, item.propertyId, item.id, priced);
  }
  const removed = existingLines.filter((l) => l.status === 'scheduled' && !nights.has(l.serviceDate));
  if (removed.length) await tx.update(schema.chargeScheduleLines).set({ status: 'cancelled' }).where(inArray(schema.chargeScheduleLines.id, removed.map((l) => l.id)));
  if (change.repriceKept && change.pricedNights) await repriceScheduled(tx, item.id, change.pricedNights);
  await refreshBookedTotal(tx, item.reservationId);

  await tx
    .update(schema.reservationItems)
    .set({ checkIn, checkOut, productId, ratePlanId, roomTypeId: product.roomTypeId, assignmentFixed: change.roomId ? change.fixedAssignment !== false : item.assignmentFixed, version: sql`${schema.reservationItems.version} + 1` })
    .where(eq(schema.reservationItems.id, item.id));

  const touchesOpenDate = (from: string, to: string) => from <= businessDate && businessDate <= to;
  if (touchesOpenDate(item.checkIn, item.checkOut) || touchesOpenDate(checkIn, checkOut)) {
    await recordCloseInput(tx, ctx, { propertyId: item.propertyId, businessDate, sourceType: 'reservation_item', sourceId: item.id });
  }
  await emit(tx, ctx, { propertyId: item.propertyId, type: 'inventory.changed', aggregateId: item.id, payload: { from: item.checkIn < checkIn ? item.checkIn : checkIn, to: item.checkOut > checkOut ? item.checkOut : checkOut, productId: item.productId } });
  return { roomIds, previousRoomIds: previous.roomIds };
}

export async function moveItem(ctx: Ctx, input: MoveInput): Promise<ReservationDetail> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservationItems.propertyId, reservationId: schema.reservationItems.reservationId }).from(schema.reservationItems).where(eq(schema.reservationItems.id, input.itemId));
    if (!peek) throw notFound('Reservation item');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    await lockReservation(tx, peek.reservationId);
    const [item] = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.id, input.itemId)).for('update');
    if (!item) throw notFound('Reservation item');
    if (item.version !== input.expectedVersion) throw conflict('version_conflict', 'This stay was changed by someone else. Reload to see the latest.');
    if (!['held', 'confirmed', 'checked_in'].includes(item.status)) throw invalid('invalid_state', `A ${item.status} stay cannot be moved`);
    const checkIn = input.checkIn ?? item.checkIn;
    const checkOut = input.checkOut ?? item.checkOut;
    if (item.status !== 'checked_in' && checkIn < businessDate) throw invalid('invalid_dates', 'Check-in cannot be before the open business date');
    // Nights being added are a new sale. The nights the stay already has are not.
    const added = eachNight(checkIn, checkOut).filter((n) => n < item.checkIn || n >= item.checkOut);
    if (added.length) await assertNotEntireOnly(tx, ctx, item.propertyId, item.productId, added[0] as string, addDays(added.at(-1) as string, 1));

    const { roomIds, previousRoomIds } = await changeStayTx(tx, ctx, { item, businessDate, checkIn, checkOut, roomId: input.roomId, fixedAssignment: input.fixedAssignment });
    const version = await bumpReservation(tx, item.reservationId);
    await emit(tx, ctx, { propertyId: item.propertyId, type: 'reservation.changed', aggregateId: item.reservationId, aggregateVersion: version, payload: { itemId: item.id, checkIn, checkOut } });
    await audit(tx, ctx, { propertyId: item.propertyId, action: 'reservation.move', entityType: 'reservation_item', entityId: item.id, summary: { from: { checkIn: item.checkIn, checkOut: item.checkOut, rooms: previousRoomIds }, to: { checkIn, checkOut, rooms: roomIds } } });
    return getReservationTx(tx, ctx, item.reservationId);
  });
}

async function allocateWithFallback(tx: Tx, ctx: Ctx, propertyId: string, product: Awaited<ReturnType<typeof loadProduct>>, from: string, to: string, itemId: string, preferred: string | undefined, preferredIsRequired: boolean): Promise<string[]> {
  const owner = { type: 'reservation_item' as const, id: itemId };
  if (!preferred || preferredIsRequired || product.kind !== 'room_type') {
    return allocate(tx, ctx, { propertyId, product, from, to, owner, preferredRoomId: preferred });
  }
  // Keep the guest in the same room when possible; a failed preference for a pooled type falls through to any room.
  const free = rowsOf<{ taken: number }>(
    await tx.execute(sql`SELECT count(*) AS taken FROM room_night_claims WHERE tenant_id = ${ctx.tenantId}::uuid AND room_id = ${preferred}::uuid AND stay_date >= ${from}::date AND stay_date < ${to}::date`),
  );
  return allocate(tx, ctx, { propertyId, product, from, to, owner, preferredRoomId: free[0]?.taken === 0 ? preferred : undefined });
}

/**
 * Cases about where a stay sleeps. Cancelling the stay or giving it rooms answers them. A payment to refund or a channel
 * message that was never applied is not answered by anything that happens to the booking, so a person closes those.
 */
const ROOM_CASES = ['oversale', 'fragmentation', 'amendment_conflict'] as const;

export async function closeOpenExceptions(tx: Tx, ctx: Ctx, reservationId: string, resolution: string): Promise<void> {
  await tx
    .update(schema.allocationExceptions)
    .set({ status: 'resolved', resolution, resolvedBy: ctx.actor, resolvedAt: ctx.clock.now() })
    .where(and(eq(schema.allocationExceptions.reservationId, reservationId), eq(schema.allocationExceptions.status, 'open'), inArray(schema.allocationExceptions.kind, [...ROOM_CASES])));
}

/** Releases only this reservation's claims. Blocks and other bookings on the same rooms are untouched. */
export async function cancelReservationTx(tx: Tx, ctx: Ctx, input: { reservationId: string; expectedVersion?: number; reason: string; noShow?: boolean; businessDate: string }): Promise<void> {
  const r = await lockReservation(tx, input.reservationId, input.expectedVersion);
  const target: ReservationStatus = input.noShow ? 'no_show' : 'cancelled';
  if (r.status !== 'confirmed' && r.status !== 'held') throw invalid('invalid_state', `A ${r.status} reservation cannot be ${input.noShow ? 'marked no-show' : 'cancelled'}`);
  const items = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, r.id));
  for (const item of items) {
    await releaseClaims(tx, ctx, r.propertyId, { type: 'reservation_item', id: item.id });
    await tx.update(schema.chargeScheduleLines).set({ status: 'cancelled' }).where(and(eq(schema.chargeScheduleLines.itemId, item.id), eq(schema.chargeScheduleLines.status, 'scheduled')));
    await tx.update(schema.reservationItems).set({ status: target, version: sql`${schema.reservationItems.version} + 1` }).where(eq(schema.reservationItems.id, item.id));
    await tx.update(schema.assignmentSegments).set({ endedAt: ctx.clock.now() }).where(and(eq(schema.assignmentSegments.itemId, item.id), sql`${schema.assignmentSegments.endedAt} IS NULL`));
    await recordStayInput(tx, ctx, r.propertyId, input.businessDate, item.id, item.checkIn, item.checkOut);
    await emit(tx, ctx, { propertyId: r.propertyId, type: 'inventory.changed', aggregateId: item.id, payload: { from: item.checkIn, to: item.checkOut, productId: item.productId } });
  }
  const version = await bumpReservation(tx, r.id, { status: target, cancelledAt: ctx.clock.now(), cancelledBusinessDate: input.businessDate, cancellationReason: input.reason });
  // Nothing is left to decide about a stay that no longer exists, and a stale case must not be able to claim rooms for it.
  await closeOpenExceptions(tx, ctx, r.id, `Reservation ${target === 'no_show' ? 'marked no-show' : 'cancelled'}: ${input.reason}`);
  await emit(tx, ctx, { propertyId: r.propertyId, type: 'reservation.changed', aggregateId: r.id, aggregateVersion: version, payload: { status: target } });
  await audit(tx, ctx, { propertyId: r.propertyId, action: `reservation.${target}`, entityType: 'reservation', entityId: r.id, reason: input.reason });
}

export async function cancelReservation(ctx: Ctx, input: { reservationId: string; expectedVersion: number; reason: string; noShow?: boolean }): Promise<ReservationDetail> {
  if (!input.reason.trim()) throw invalid('reason_required', 'A reason is required');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservations.propertyId }).from(schema.reservations).where(eq(schema.reservations.id, input.reservationId));
    if (!peek) throw notFound('Reservation');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    await cancelReservationTx(tx, ctx, { ...input, businessDate });
    return getReservationTx(tx, ctx, input.reservationId);
  });
}

export async function confirmHeldReservation(ctx: Ctx, input: { reservationId: string; expectedVersion: number }): Promise<ReservationDetail> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservations.propertyId }).from(schema.reservations).where(eq(schema.reservations.id, input.reservationId));
    if (!peek) throw notFound('Reservation');
    await closeFence(tx, ctx, peek.propertyId);
    const r = await lockReservation(tx, input.reservationId, input.expectedVersion);
    if (r.status !== 'held') throw invalid('invalid_state', 'Only a held reservation can be confirmed');
    await tx.update(schema.reservationItems).set({ status: 'confirmed', version: sql`${schema.reservationItems.version} + 1` }).where(eq(schema.reservationItems.reservationId, r.id));
    const version = await bumpReservation(tx, r.id, { status: 'confirmed' });
    await emit(tx, ctx, { propertyId: r.propertyId, type: 'reservation.confirmed', aggregateId: r.id, aggregateVersion: version });
    await audit(tx, ctx, { propertyId: r.propertyId, action: 'reservation.confirm', entityType: 'reservation', entityId: r.id });
    return getReservationTx(tx, ctx, r.id);
  });
}
