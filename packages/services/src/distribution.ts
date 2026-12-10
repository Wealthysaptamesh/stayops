import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, computeTax, eachNight, selectTaxRule } from '@stayops/domain';
import type { ChannelAdapter, PublishResult } from '@stayops/adapters';
import { and, asc, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, DomainError, invalid, notFound } from './errors';
import { allocate, loadProduct } from './inventory/allocator';
import { roomTypeOccupancyTx } from './inventory/occupancy';
import { loadTaxRules, type PricedNight } from './quotes';
import { bumpReservation, cancelReservationTx, changeStayTx, closeOpenExceptions, createReservationTx, refreshBookedTotal, repriceScheduled } from './reservations';
import { audit, emit, rowsOf } from './support';

export async function createConnection(ctx: Ctx, input: { propertyId: string; provider: string; displayName: string; simulated?: boolean; externalRef?: string }): Promise<{ id: string }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx
      .insert(schema.channelConnections)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, provider: input.provider, displayName: input.displayName, simulated: input.simulated ?? true, externalRef: input.externalRef ?? null, state: 'mapping_required' })
      .returning({ id: schema.channelConnections.id });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'channel.connect', entityType: 'channel_connection', entityId: row?.id as string, summary: { provider: input.provider } });
    return { id: row?.id as string };
  });
}

export async function addChannelMapping(
  ctx: Ctx,
  input: { connectionId: string; roomTypeId: string; ratePlanId: string; productId: string; externalRoomId: string; externalRateId: string; sharedResourceSupported?: boolean },
): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [connection] = await tx.select({ propertyId: schema.channelConnections.propertyId }).from(schema.channelConnections).where(eq(schema.channelConnections.id, input.connectionId));
    if (!connection) throw notFound('Connection');
    const [type] = await tx.select({ id: schema.roomTypes.id }).from(schema.roomTypes).where(and(eq(schema.roomTypes.id, input.roomTypeId), eq(schema.roomTypes.propertyId, connection.propertyId)));
    const [plan] = await tx.select({ id: schema.ratePlans.id }).from(schema.ratePlans).where(and(eq(schema.ratePlans.id, input.ratePlanId), eq(schema.ratePlans.propertyId, connection.propertyId)));
    const [product] = await tx.select({ id: schema.sellableProducts.id }).from(schema.sellableProducts).where(and(eq(schema.sellableProducts.id, input.productId), eq(schema.sellableProducts.propertyId, connection.propertyId)));
    if (!type || !plan || !product) throw notFound('Room type, rate plan or product');
    // Nightly pooled counts cannot express shared rooms, so these stay out of pooled mappings by default.
    const [shared] = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*) AS n FROM product_resources pr
        JOIN rooms r ON r.tenant_id = pr.tenant_id AND r.id = pr.room_id
        WHERE pr.tenant_id = ${ctx.tenantId}::uuid AND r.room_type_id = ${input.roomTypeId}::uuid`),
    );
    if ((shared?.n ?? 0) > 0 && !input.sharedResourceSupported) {
      throw invalid('linked_rooms_not_mappable', 'Rooms in this type are also sold in a linked product. Sell that product direct-only, or use a provider tested for shared rooms.');
    }
    const { sharedResourceSupported: _ignored, ...values } = input;
    await tx.insert(schema.channelMappings).values({ tenantId: ctx.tenantId, ...values });
  });
}

export async function activateConnection(ctx: Ctx, connectionId: string): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const mappings = await tx.select({ id: schema.channelMappings.id }).from(schema.channelMappings).where(eq(schema.channelMappings.connectionId, connectionId)).limit(1);
    if (!mappings.length) throw invalid('mapping_required', 'Map at least one room and rate before going live');
    const [row] = await tx.update(schema.channelConnections).set({ state: 'live', version: sql`${schema.channelConnections.version} + 1` }).where(eq(schema.channelConnections.id, connectionId)).returning();
    if (!row) throw notFound('Connection');
    await audit(tx, ctx, { propertyId: row.propertyId, action: 'channel.activate', entityType: 'channel_connection', entityId: row.id });
  });
}

export async function pauseConnection(ctx: Ctx, connectionId: string): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.update(schema.channelConnections).set({ state: 'paused' }).where(eq(schema.channelConnections.id, connectionId)).returning();
    if (!row) throw notFound('Connection');
    await audit(tx, ctx, { propertyId: row.propertyId, action: 'channel.pause', entityType: 'channel_connection', entityId: row.id });
  });
}

export interface ConnectionHealth {
  id: string;
  provider: string;
  displayName: string;
  state: string;
  simulated: boolean;
  lastSuccessAt: Date | null;
  lastError: string | null;
  queued: number;
  failed: number;
  unknown: number;
}

export async function getConnectionHealth(ctx: Ctx, propertyId: string): Promise<ConnectionHealth[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.propertyId, propertyId)).orderBy(asc(schema.channelConnections.createdAt));
    const counts = rowsOf<{ connection_id: string; state: string; n: number }>(
      await tx.execute(sql`SELECT connection_id, state, count(*) AS n FROM channel_publications WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND state IN ('queued', 'failed', 'unknown') GROUP BY connection_id, state`),
    );
    const count = (id: string, state: string) => counts.find((c) => c.connection_id === id && c.state === state)?.n ?? 0;
    return rows.map((c) => ({ id: c.id, provider: c.provider, displayName: c.displayName, state: c.state, simulated: c.simulated, lastSuccessAt: c.lastSuccessAt, lastError: c.lastError, queued: count(c.id, 'queued'), failed: count(c.id, 'failed'), unknown: count(c.id, 'unknown') }));
  });
}

export interface ChannelStay {
  externalRoomId: string;
  externalRateId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  guestName: string;
  nightlyMinor: number;
  /** The price of each night, when the source gives one per night. Every night of the stay must then have one. */
  nightsMinor?: Record<string, number>;
  /** The source nightly price already includes tax; use the hotel's tax rate to split it. */
  pricesIncludeTax?: boolean;
  /** The currency the source priced in. A booking in another currency than the hotel's goes to a person. */
  currency?: string;
  guestEmail?: string;
  guestPhone?: string;
  otaName?: string;
  otaReservationCode?: string;
}

export interface ChannelEventInput {
  connectionId: string;
  eventKey: string;
  externalReservationId: string;
  sourceRevision: number;
  kind: 'new' | 'modified' | 'cancelled';
  stay: ChannelStay;
}

export interface IngestResult {
  eventId: string;
  status: 'processed' | 'stale' | 'failed' | 'received';
  reservationId?: string;
  error?: string;
}

/** Durable receipt only. Transport can be acknowledged after this and the event processed asynchronously. */
export async function receiveChannelEvent(ctx: Ctx, input: ChannelEventInput): Promise<IngestResult> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => receiveChannelEventTx(tx, ctx, input));
}

export async function receiveChannelEventTx(tx: Tx, ctx: Ctx, input: ChannelEventInput): Promise<IngestResult> {
  const [connection] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, input.connectionId));
  if (!connection) throw notFound('Connection');
  const [inserted] = await tx
    .insert(schema.inboundEvents)
    .values({
      tenantId: ctx.tenantId,
      propertyId: connection.propertyId,
      connectionId: connection.id,
      eventKey: input.eventKey,
      externalReservationId: input.externalReservationId,
      sourceRevision: input.sourceRevision,
      kind: input.kind,
      payload: input.stay,
      receivedAt: ctx.clock.now(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.inboundEvents.id });
  if (inserted) return { eventId: inserted.id, status: 'received' };
  const [existing] = await tx
    .select()
    .from(schema.inboundEvents)
    .where(and(eq(schema.inboundEvents.connectionId, connection.id), eq(schema.inboundEvents.eventKey, input.eventKey)));
  return { eventId: existing?.id as string, status: existing?.status as IngestResult['status'] };
}

/** Each night at the price the source sold it for: its own price where the source gives one per night. */
async function nightsFromSource(tx: Tx, ctx: Ctx, propertyId: string, stay: ChannelStay): Promise<PricedNight[]> {
  const rules = await loadTaxRules(tx, ctx, propertyId);
  return eachNight(stay.checkIn, stay.checkOut).map((stayDate) => {
    const base = stay.nightsMinor ? stay.nightsMinor[stayDate] : stay.nightlyMinor;
    if (base === undefined || !Number.isSafeInteger(base) || base < 0) throw invalid('night_price_missing', `The source gave no price for the night of ${stayDate}`);
    const rule = selectTaxRule(rules, 'room', stayDate, base);
    if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for room charges on ${stayDate}`);
    const tax = computeTax(base, stay.pricesIncludeTax ? { ...rule, inclusive: true } : rule);
    return { stayDate, baseMinor: base, supplementMinor: 0, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, tax };
  });
}

const isInventoryConflict = (e: unknown): e is DomainError => e instanceof DomainError && e.code === 'inventory_conflict';

async function openException(tx: Tx, ctx: Ctx, input: { propertyId: string; reservationId?: string; itemId?: string; paymentIntentId?: string; kind: 'oversale' | 'fragmentation' | 'amendment_conflict' | 'paid_unallocated' | 'intake_failed'; detail: Record<string, unknown> }): Promise<void> {
  const [row] = await tx.insert(schema.allocationExceptions).values({ tenantId: ctx.tenantId, ...input }).returning({ id: schema.allocationExceptions.id });
  await emit(tx, ctx, { propertyId: input.propertyId, type: 'allocation.exception', aggregateId: row?.id as string, payload: { kind: input.kind } });
  await audit(tx, ctx, { propertyId: input.propertyId, action: 'exception.open', entityType: 'allocation_exception', entityId: row?.id as string, summary: { kind: input.kind, ...input.detail } });
}

export { openException };

/**
 * Applies one provider revision. A newer revision always wins regardless of delivery order. A confirmed source
 * reservation is always kept, even when no room can be secured for it. An event that cannot be applied at all is
 * marked failed and handed to a person, so it never blocks the events behind it and never disappears.
 */
export async function processChannelEvent(ctx: Ctx, eventId: string): Promise<IngestResult> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.inboundEvents.propertyId }).from(schema.inboundEvents).where(eq(schema.inboundEvents.id, eventId));
    if (!peek) throw notFound('Event');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [event] = await tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, eventId)).for('update');
    if (!event) throw notFound('Event');
    if (event.status !== 'received') return { eventId, status: event.status as IngestResult['status'] };
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${event.connectionId}:${event.externalReservationId}`}))`);

    const finish = async (status: 'processed' | 'stale' | 'failed', extra: { reservationId?: string; error?: string } = {}): Promise<IngestResult> => {
      await tx.update(schema.inboundEvents).set({ status, error: extra.error ?? null, processedAt: ctx.clock.now() }).where(eq(schema.inboundEvents.id, event.id));
      return { eventId, status, ...extra };
    };
    const failIntake = async (error: string, reservationId?: string): Promise<IngestResult> => {
      const stay = event.payload as ChannelStay;
      await openException(tx, ctx, { propertyId: event.propertyId, reservationId, kind: 'intake_failed', detail: { eventId: event.id, kind: event.kind, externalRef: event.externalReservationId, guest: stay.guestName, requested: { checkIn: stay.checkIn, checkOut: stay.checkOut }, error } });
      return finish('failed', { reservationId, error });
    };

    try {
      return await tx.transaction((sp) => applyChannelEvent(sp, ctx, event, businessDate, finish, failIntake));
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      return failIntake(err.message);
    }
  });
}

type Finish = (status: 'processed' | 'stale' | 'failed', extra?: { reservationId?: string; error?: string }) => Promise<IngestResult>;
type FailIntake = (error: string, reservationId?: string) => Promise<IngestResult>;

async function applyChannelEvent(tx: Tx, ctx: Ctx, event: typeof schema.inboundEvents.$inferSelect, businessDate: string, finish: Finish, failIntake: FailIntake): Promise<IngestResult> {
  const stay = event.payload as ChannelStay;
  const [existing] = await tx
    .select()
    .from(schema.reservations)
    .where(and(eq(schema.reservations.connectionId, event.connectionId), eq(schema.reservations.externalRef, event.externalReservationId)))
    .for('update');
  if (existing && (existing.sourceRevision ?? 0) >= event.sourceRevision) return finish('stale', { reservationId: existing.id });

  // Checked before the mapping: cancelling a stay we hold needs no mapping, and one may have changed since it was booked.
  if (event.kind === 'cancelled' && existing) {
    if (existing.status === 'confirmed' || existing.status === 'held') {
      await cancelReservationTx(tx, ctx, { reservationId: existing.id, reason: 'Cancelled at source', businessDate });
      await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision });
      return finish('processed', { reservationId: existing.id });
    }
    await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision });
    if (existing.status === 'cancelled') return finish('processed', { reservationId: existing.id });
    return failIntake(`Source cancelled a reservation that is already ${existing.status}`, existing.id);
  }

  const [mapping] = await tx
    .select()
    .from(schema.channelMappings)
    .where(and(eq(schema.channelMappings.connectionId, event.connectionId), eq(schema.channelMappings.externalRoomId, stay.externalRoomId), eq(schema.channelMappings.externalRateId, stay.externalRateId)));
  if (!mapping) return failIntake(`No mapping for room ${stay.externalRoomId}, rate ${stay.externalRateId}`, existing?.id);
  if (stay.currency) {
    const [property] = await tx.select({ currency: schema.properties.currency }).from(schema.properties).where(eq(schema.properties.id, event.propertyId));
    if (stay.currency.toUpperCase() !== property?.currency) return failIntake(`The source priced this booking in ${stay.currency}, but the hotel works in ${property?.currency}`, existing?.id);
  }

  const base = {
    propertyId: event.propertyId,
    source: 'ota' as const,
    guest: { fullName: stay.guestName, ...(stay.guestEmail ? { email: stay.guestEmail } : {}), ...(stay.guestPhone ? { phone: stay.guestPhone } : {}) },
    payerType: 'ota' as const,
    externalRef: event.externalReservationId,
    connectionId: event.connectionId,
    sourceRevision: event.sourceRevision,
    idempotencyKey: event.eventKey,
    items: [{ productId: mapping.productId, ratePlanId: mapping.ratePlanId, checkIn: stay.checkIn, checkOut: stay.checkOut, adults: stay.adults, children: stay.children }],
  };

  if (event.kind === 'cancelled') {
    // Remember the cancellation, so a delayed "new" with a lower revision cannot create a live booking.
    const tomb = await createReservationTx(tx, ctx, base, { allocateInventory: false, pricedNights: [], allocationStatus: 'unallocated' });
    await tx.update(schema.reservationItems).set({ status: 'cancelled' }).where(eq(schema.reservationItems.reservationId, tomb.reservationId));
    await bumpReservation(tx, tomb.reservationId, { status: 'cancelled', cancelledAt: ctx.clock.now(), cancelledBusinessDate: businessDate, cancellationReason: 'Cancelled at source before the booking was received' });
    return finish('processed', { reservationId: tomb.reservationId });
  }

  if (stay.checkOut <= stay.checkIn) return failIntake(`The stay ends on ${stay.checkOut}, before or on its start date ${stay.checkIn}`, existing?.id);
  const nights = await nightsFromSource(tx, ctx, event.propertyId, stay);

  if (!existing) {
    try {
      const created = await tx.transaction((sp) => createReservationTx(sp, ctx, base, { pricedNights: nights }));
      return finish('processed', { reservationId: created.reservationId });
    } catch (err) {
      if (!isInventoryConflict(err)) throw err;
      const created = await createReservationTx(tx, ctx, base, { allocateInventory: false, pricedNights: nights, allocationStatus: 'unallocated' });
      const perNightFull = (err.details as { perNightFull?: boolean } | undefined)?.perNightFull ?? true;
      await openException(tx, ctx, {
        propertyId: event.propertyId,
        reservationId: created.reservationId,
        itemId: created.itemIds[0],
        kind: perNightFull ? 'oversale' : 'fragmentation',
        detail: { externalRef: event.externalReservationId, checkIn: stay.checkIn, checkOut: stay.checkOut, guest: stay.guestName },
      });
      return finish('processed', { reservationId: created.reservationId });
    }
  }

  if (existing.status !== 'confirmed' && existing.status !== 'held') {
    await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision });
    return failIntake(`Source changed a reservation that is already ${existing.status}`, existing.id);
  }
  const [item] = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, existing.id)).for('update');
  if (!item) return failIntake('Reservation has no stay', existing.id);

  await tx.update(schema.guests).set({ fullName: stay.guestName }).where(eq(schema.guests.id, existing.guestId));
  await tx.update(schema.reservationItems).set({ adults: stay.adults, children: stay.children }).where(eq(schema.reservationItems.id, item.id));
  const amended = { ...item, adults: stay.adults, children: stay.children };

  // Same room type and dates: no claim moves, but the price and party the source restated are still the contract.
  if (item.checkIn === stay.checkIn && item.checkOut === stay.checkOut && item.productId === mapping.productId && item.ratePlanId === mapping.ratePlanId) {
    await repriceScheduled(tx, item.id, nights);
    await refreshBookedTotal(tx, existing.id);
    const reverted = existing.allocationStatus === 'amendment_allocation_conflict';
    await tx.update(schema.reservationItems).set({ requestedCheckIn: null, requestedCheckOut: null, version: sql`${schema.reservationItems.version} + 1` }).where(eq(schema.reservationItems.id, item.id));
    await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision, allocationStatus: reverted ? 'allocated' : existing.allocationStatus });
    if (reverted) await closeOpenExceptions(tx, ctx, existing.id, `Source revision ${event.sourceRevision} returned to the protected stay`);
    if (item.checkIn <= businessDate) await recordCloseInput(tx, ctx, { propertyId: event.propertyId, businessDate, sourceType: 'reservation_item', sourceId: item.id });
    return finish('processed', { reservationId: existing.id });
  }

  try {
    await tx.transaction((sp) => changeStayTx(sp, ctx, { item: amended, businessDate, checkIn: stay.checkIn, checkOut: stay.checkOut, pricedNights: nights, repriceKept: true, productId: mapping.productId, ratePlanId: mapping.ratePlanId }));
    await tx.update(schema.reservationItems).set({ requestedCheckIn: null, requestedCheckOut: null }).where(eq(schema.reservationItems.id, item.id));
    await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision, allocationStatus: 'allocated' });
    await closeOpenExceptions(tx, ctx, existing.id, `Source revision ${event.sourceRevision} secured a room`);
    return finish('processed', { reservationId: existing.id });
  } catch (err) {
    if (!isInventoryConflict(err)) throw err;
    // The new revision is the contract. Any old claims stay as visible protection until a person resolves it.
    await closeOpenExceptions(tx, ctx, existing.id, `Replaced by source revision ${event.sourceRevision}`);
    await tx.update(schema.reservationItems).set({ requestedCheckIn: stay.checkIn, requestedCheckOut: stay.checkOut, version: sql`${schema.reservationItems.version} + 1` }).where(eq(schema.reservationItems.id, item.id));
    await bumpReservation(tx, existing.id, { sourceRevision: event.sourceRevision, allocationStatus: existing.allocationStatus === 'unallocated' ? 'unallocated' : 'amendment_allocation_conflict' });
    await openException(tx, ctx, {
      propertyId: event.propertyId,
      reservationId: existing.id,
      itemId: item.id,
      kind: 'amendment_conflict',
      detail: { requested: { checkIn: stay.checkIn, checkOut: stay.checkOut, productId: mapping.productId, ratePlanId: mapping.ratePlanId }, protected: { checkIn: item.checkIn, checkOut: item.checkOut }, nightlyMinor: stay.nightlyMinor },
    });
    return finish('processed', { reservationId: existing.id });
  }
}

export async function ingestChannelEvent(ctx: Ctx, input: ChannelEventInput): Promise<IngestResult> {
  const received = await receiveChannelEvent(ctx, input);
  if (received.status !== 'received') return received;
  return processChannelEvent(ctx, received.eventId);
}

/** The booking a kept payment belongs to, as it stands now. `live` is false once the stay is cancelled or a no-show. */
export interface BookedReservation {
  id: string;
  code: string;
  status: string;
  live: boolean;
}

const ENDED_STATUSES = ['cancelled', 'no_show'];

/**
 * What a case is about. It is fixed by what was recorded when the case opened, so a later change to the booking cannot
 * rename it. An extra payment from a booked guest stays an extra payment after that booking is cancelled.
 */
export type ExceptionCase = 'oversale' | 'fragmentation' | 'amendment_conflict' | 'intake_failed' | 'paid_no_room' | 'extra_payment' | 'payment_to_refund';

export interface ExceptionSummary {
  case: ExceptionCase;
  /** What happened, from the record. */
  title: string;
  /** Where the booking stands now, shown beside the record rather than over it. */
  now: string;
}

const CASE_TITLES: Record<ExceptionCase, string> = {
  oversale: 'Booking with no room available',
  fragmentation: 'No single room for the whole stay',
  amendment_conflict: 'Channel change could not be applied',
  intake_failed: 'Channel message could not be applied',
  paid_no_room: 'Payment received with no room',
  extra_payment: 'Extra payment to refund',
  payment_to_refund: 'Payment to refund',
};

/** A booked guest's stay as it stands now. Only a booking that was live when the money arrived is ever named here. */
const BOOKED_NOW: Record<string, string> = {
  held: 'is booked and paid',
  confirmed: 'is booked and paid',
  checked_in: 'is in house and paid',
  checked_out: 'has checked out',
  cancelled: 'was cancelled after this payment',
  no_show: 'was marked no-show after this payment',
};

const ENDED_WORDS: Record<string, string> = { cancelled: 'cancelled', no_show: 'a no-show' };

/** One reading of a case for every screen. See {@link ExceptionCase}. */
export function describeException(e: { kind: string; detail: unknown }, reservation: { code: string | null; status: string | null }, booked: BookedReservation | null): ExceptionSummary {
  const d = (e.detail ?? {}) as { cause?: string; reason?: string; bookedReservationId?: string; bookedReservationCode?: string };
  if (e.kind === 'paid_unallocated') {
    if (d.bookedReservationId) {
      const code = booked?.code ?? d.bookedReservationCode ?? 'The booking';
      return { case: 'extra_payment', title: CASE_TITLES.extra_payment, now: `${code} ${BOOKED_NOW[booked?.status ?? ''] ?? 'was booked when this was paid'}. Refund the extra payment` };
    }
    // Cases recorded before causes existed are named by their reason. Any other has no booking to speak of.
    if (d.cause === 'no_room' || d.cause === 'not_confirmed' || /^Paid (after|but)/.test(d.reason ?? '')) return { case: 'paid_no_room', title: CASE_TITLES.paid_no_room, now: 'A guest has paid and needs a refund or a room' };
    return { case: 'payment_to_refund', title: CASE_TITLES.payment_to_refund, now: 'A refund has been requested for this payment' };
  }
  const kind = e.kind as ExceptionCase;
  const ended = ENDED_WORDS[reservation.status ?? ''];
  const now = reservation.code ? `Reservation ${reservation.code}${ended ? ` (now ${ended})` : ''} needs a decision` : 'A channel message needs a decision';
  return { case: kind, title: CASE_TITLES[kind] ?? 'Allocation decision needed', now };
}

/** Looks the bookings up afresh, because a stay can be cancelled after its exception was recorded. */
export async function bookedReservations(tx: Tx, exceptions: Array<{ detail: unknown }>): Promise<Map<string, BookedReservation>> {
  const ids = [...new Set(exceptions.map((e) => (e.detail as { bookedReservationId?: string } | null)?.bookedReservationId).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map();
  const rows = await tx.select({ id: schema.reservations.id, code: schema.reservations.code, status: schema.reservations.status }).from(schema.reservations).where(inArray(schema.reservations.id, ids));
  return new Map(rows.map((r) => [r.id, { ...r, live: !ENDED_STATUSES.includes(r.status) }]));
}

export interface ExceptionView {
  id: string;
  kind: string;
  status: string;
  reservationId: string | null;
  reservationCode: string | null;
  guestName: string | null;
  itemId: string | null;
  /** The reservation's status now. The case's own record of what happened is in `detail` and does not follow it. */
  reservationStatus: string | null;
  paymentIntentId: string | null;
  detail: Record<string, unknown>;
  /** For money kept without a room: the booking the guest holds, read now rather than when the money arrived. */
  bookedReservation: BookedReservation | null;
  /** The reading every screen shows, so the Today board and this list cannot disagree. */
  summary: ExceptionSummary;
  resolution: string | null;
  createdAt: Date;
}

export async function listExceptions(ctx: Ctx, input: { propertyId: string; status?: 'open' | 'resolved' }): Promise<ExceptionView[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .select({ e: schema.allocationExceptions, code: schema.reservations.code, reservationStatus: schema.reservations.status, guestName: schema.guests.fullName })
      .from(schema.allocationExceptions)
      .leftJoin(schema.reservations, eq(schema.reservations.id, schema.allocationExceptions.reservationId))
      .leftJoin(schema.guests, eq(schema.guests.id, schema.reservations.guestId))
      .where(and(eq(schema.allocationExceptions.propertyId, input.propertyId), input.status ? eq(schema.allocationExceptions.status, input.status) : undefined))
      .orderBy(desc(schema.allocationExceptions.createdAt));
    const booked = await bookedReservations(tx, rows.map(({ e }) => e));
    return rows.map(({ e, code, reservationStatus, guestName }) => {
      const bookedReservation = booked.get((e.detail as { bookedReservationId?: string }).bookedReservationId ?? '') ?? null;
      return { id: e.id, kind: e.kind, status: e.status, reservationId: e.reservationId, reservationCode: code, reservationStatus, guestName, itemId: e.itemId, paymentIntentId: e.paymentIntentId, detail: e.detail as Record<string, unknown>, bookedReservation, summary: describeException(e, { code, status: reservationStatus }, bookedReservation), resolution: e.resolution, createdAt: e.createdAt };
    });
  });
}

/**
 * Every action rechecks the stay as it is now. A case can be older than the last thing that happened to its
 * reservation, and acting on what it remembers could claim rooms for a stay that no longer needs them.
 */
export async function resolveException(ctx: Ctx, input: { exceptionId: string; action: 'allocate' | 'keep_protected' | 'cancel_reservation' | 'retry_event' | 'note'; note: string }): Promise<void> {
  if (!input.note.trim()) throw invalid('reason_required', 'Record how this was resolved');
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.allocationExceptions.propertyId }).from(schema.allocationExceptions).where(eq(schema.allocationExceptions.id, input.exceptionId));
    if (!peek) throw notFound('Exception');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [ex] = await tx.select().from(schema.allocationExceptions).where(eq(schema.allocationExceptions.id, input.exceptionId)).for('update');
    if (!ex) throw notFound('Exception');
    if (ex.status !== 'open') throw conflict('invalid_state', 'This case is already resolved');

    if (input.action === 'retry_event') {
      const eventId = (ex.detail as { eventId?: string }).eventId;
      if (!eventId) throw invalid('invalid_action', 'This case has no channel event to try again');
      await tx.update(schema.inboundEvents).set({ status: 'received', error: null, processedAt: null }).where(and(eq(schema.inboundEvents.id, eventId), eq(schema.inboundEvents.status, 'failed')));
    } else if (input.action !== 'note') {
      if (!ex.reservationId || !ex.itemId) throw invalid('invalid_action', 'This case has no reservation to act on');
      const [item] = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.id, ex.itemId)).for('update');
      if (!item) throw notFound('Reservation item');
      if (item.status !== 'confirmed' && item.status !== 'held') throw invalid('invalid_state', `This stay is already ${item.status}`);
      const [claims] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*) AS n FROM room_night_claims WHERE tenant_id = ${ctx.tenantId}::uuid AND owner_type = 'reservation_item' AND owner_id = ${item.id}::uuid`));
      const hasRoom = (claims?.n ?? 0) > 0;

      if (input.action === 'cancel_reservation') {
        await cancelReservationTx(tx, ctx, { reservationId: ex.reservationId, reason: input.note, businessDate });
      } else if (ex.kind === 'amendment_conflict') {
        if (input.action === 'allocate') {
          if (!item.requestedCheckIn || !item.requestedCheckOut) throw invalid('invalid_state', 'The channel has since replaced this request');
          const detail = ex.detail as { nightlyMinor?: number; requested?: { productId?: string; ratePlanId?: string } };
          const nights = detail.nightlyMinor
            ? await nightsFromSource(tx, ctx, ex.propertyId, { externalRoomId: '', externalRateId: '', checkIn: item.requestedCheckIn, checkOut: item.requestedCheckOut, adults: item.adults, children: item.children, guestName: '', nightlyMinor: detail.nightlyMinor })
            : undefined;
          await changeStayTx(tx, ctx, { item, businessDate, checkIn: item.requestedCheckIn, checkOut: item.requestedCheckOut, pricedNights: nights, repriceKept: Boolean(nights), productId: detail.requested?.productId, ratePlanId: detail.requested?.ratePlanId });
        } else if (input.action === 'keep_protected' && !hasRoom) {
          throw invalid('no_room_to_protect', 'This stay holds no room, so there is nothing to keep. Assign a room or cancel.');
        }
        await tx.update(schema.reservationItems).set({ requestedCheckIn: null, requestedCheckOut: null }).where(eq(schema.reservationItems.id, item.id));
        await bumpReservation(tx, ex.reservationId, { allocationStatus: 'allocated' });
      } else if (input.action === 'allocate') {
        if (hasRoom) throw conflict('already_allocated', 'This stay already holds a room');
        const product = await loadProduct(tx, ctx, item.productId);
        const roomIds = await allocate(tx, ctx, { propertyId: ex.propertyId, product, from: item.checkIn, to: item.checkOut, owner: { type: 'reservation_item', id: item.id } });
        await tx.insert(schema.assignmentSegments).values(roomIds.map((roomId) => ({ tenantId: ctx.tenantId, propertyId: ex.propertyId, itemId: item.id, roomId, fromDate: item.checkIn, toDate: item.checkOut })));
        await bumpReservation(tx, ex.reservationId, { allocationStatus: 'allocated' });
        await emit(tx, ctx, { propertyId: ex.propertyId, type: 'inventory.changed', aggregateId: item.id, payload: { from: item.checkIn, to: item.checkOut, productId: item.productId } });
      } else {
        throw invalid('invalid_action', 'This action does not apply to this case');
      }
    }

    await tx.update(schema.allocationExceptions).set({ status: 'resolved', resolution: input.note, resolvedBy: ctx.actor, resolvedAt: ctx.clock.now() }).where(eq(schema.allocationExceptions.id, ex.id));
    await audit(tx, ctx, { propertyId: ex.propertyId, action: 'exception.resolve', entityType: 'allocation_exception', entityId: ex.id, summary: { action: input.action, kind: ex.kind }, reason: input.note });
  });
}

const PUBLISHABLE = ['live', 'degraded'] as const;

async function publishableConnections(tx: Tx, ctx: Ctx, propertyId: string) {
  return tx
    .select()
    .from(schema.channelConnections)
    .where(and(eq(schema.channelConnections.tenantId, ctx.tenantId), eq(schema.channelConnections.propertyId, propertyId), inArray(schema.channelConnections.state, [...PUBLISHABLE])));
}

/** A newer intent for the same subject replaces any unsent or failed older one. */
async function enqueue(tx: Tx, ctx: Ctx, propertyId: string, connectionId: string, kind: 'rates' | 'availability', subjectKey: string, payload: Record<string, unknown>): Promise<void> {
  const previous = await tx
    .update(schema.channelPublications)
    .set({ state: 'superseded', updatedAt: ctx.clock.now() })
    .where(and(eq(schema.channelPublications.connectionId, connectionId), eq(schema.channelPublications.subjectKey, subjectKey), inArray(schema.channelPublications.state, ['queued', 'failed', 'unknown'])))
    .returning({ version: schema.channelPublications.desiredVersion });
  await tx.insert(schema.channelPublications).values({
    tenantId: ctx.tenantId,
    propertyId,
    connectionId,
    kind,
    subjectKey,
    payload,
    desiredVersion: (previous[0]?.version ?? 0) + 1,
  });
}

async function queueRatesTx(tx: Tx, ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<void> {
  for (const connection of await publishableConnections(tx, ctx, input.propertyId)) {
    await enqueue(tx, ctx, input.propertyId, connection.id, 'rates', `rates:${input.from}:${input.to}`, { from: input.from, to: input.to });
  }
}

async function queueAvailabilityTx(tx: Tx, ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<void> {
  for (const connection of await publishableConnections(tx, ctx, input.propertyId)) {
    await enqueue(tx, ctx, input.propertyId, connection.id, 'availability', `availability:${input.from}:${input.to}`, { from: input.from, to: input.to });
  }
}

/** Every rate and all availability for one connection over [from, to): a new connection's first sync, or a daily full one. */
export async function queueFullSync(ctx: Ctx, input: { connectionId: string; from: string; to: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [connection] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, input.connectionId));
    if (!connection) throw notFound('Connection');
    await enqueue(tx, ctx, connection.propertyId, connection.id, 'rates', `rates:${input.from}:${input.to}`, { from: input.from, to: input.to });
    await enqueue(tx, ctx, connection.propertyId, connection.id, 'availability', `availability:${input.from}:${input.to}`, { from: input.from, to: input.to });
  });
}

export async function queueRates(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, (tx) => queueRatesTx(tx, ctx, input));
}

export async function queueAvailability(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, (tx) => queueAvailabilityTx(tx, ctx, input));
}

const CONSUMER = 'publications';

/** Turns outbox events into publication intents. Delivery is at-least-once; consumers dedupe by event ID. */
export async function processOutbox(ctx: Ctx, propertyId: string, limit = 200): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const events = await tx
      .select()
      .from(schema.outboxEvents)
      .where(and(eq(schema.outboxEvents.propertyId, propertyId), sql`${schema.outboxEvents.dispatchedAt} IS NULL`))
      .orderBy(asc(schema.outboxEvents.seq))
      .limit(limit)
      .for('update', { skipLocked: true });
    for (const event of events) {
      const first = await tx.insert(schema.processedEvents).values({ tenantId: ctx.tenantId, consumer: CONSUMER, eventId: event.id }).onConflictDoNothing().returning({ id: schema.processedEvents.eventId });
      if (first.length) {
        const payload = event.payload as { from?: string; to?: string; cells?: number };
        if (event.type === 'inventory.changed' && payload.from && payload.to && payload.from < payload.to) {
          await queueAvailabilityTx(tx, ctx, { propertyId, from: payload.from, to: payload.to });
        } else if (event.type === 'pricing.batch.committed' && payload.from && payload.to && (payload.cells ?? 0) > 0) {
          await queueRatesTx(tx, ctx, { propertyId, from: payload.from, to: addDays(payload.to, 1) });
        }
      }
      await tx.update(schema.outboxEvents).set({ dispatchedAt: ctx.clock.now(), attempts: sql`${schema.outboxEvents.attempts} + 1` }).where(eq(schema.outboxEvents.id, event.id));
    }
    return events.length;
  });
}

export interface PublicationView {
  id: string;
  connectionId: string;
  kind: string;
  state: string;
  attempts: number;
  lastError: string | null;
  payload: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export async function listPublications(ctx: Ctx, input: { propertyId: string; limit?: number }): Promise<PublicationView[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(schema.channelPublications)
      .where(and(eq(schema.channelPublications.propertyId, input.propertyId), ne(schema.channelPublications.state, 'superseded')))
      .orderBy(desc(schema.channelPublications.createdAt))
      .limit(input.limit ?? 100);
    return rows.map((p) => ({ id: p.id, connectionId: p.connectionId, kind: p.kind, state: p.state, attempts: p.attempts, lastError: p.lastError, payload: p.payload as Record<string, unknown>, createdAt: p.createdAt, updatedAt: p.updatedAt }));
  });
}

export async function retryPublication(ctx: Ctx, publicationId: string): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [p] = await tx.select().from(schema.channelPublications).where(eq(schema.channelPublications.id, publicationId)).for('update');
    if (!p) throw notFound('Publication');
    if (p.state === 'superseded') throw conflict('publication_superseded', 'A newer update replaced this one');
    if (p.state !== 'failed' && p.state !== 'unknown') throw invalid('invalid_state', 'Only a failed or unconfirmed update can be retried');
    await tx.update(schema.channelPublications).set({ state: 'queued', nextAttemptAt: null, updatedAt: ctx.clock.now() }).where(eq(schema.channelPublications.id, p.id));
    await audit(tx, ctx, { propertyId: p.propertyId, action: 'publication.retry', entityType: 'channel_publication', entityId: p.id });
  });
}

const BACKOFF_BASE_MS = 30_000;
const MAX_AUTOMATIC_ATTEMPTS = 6;

/** Failed updates return to the queue on an exponential schedule with jitter, up to a cap. Unknown ones never do. */
export async function requeueDueFailures(ctx: Ctx, propertyId: string): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const due = await tx
      .update(schema.channelPublications)
      .set({ state: 'queued', updatedAt: ctx.clock.now() })
      .where(and(eq(schema.channelPublications.propertyId, propertyId), eq(schema.channelPublications.state, 'failed'), lt(schema.channelPublications.attempts, MAX_AUTOMATIC_ATTEMPTS), sql`${schema.channelPublications.nextAttemptAt} <= ${ctx.clock.now()}`))
      .returning({ id: schema.channelPublications.id });
    return due.length;
  });
}

/** Sends one publication. The desired state is loaded at send time, so a retry can never push stale values. */
async function buildDesired(tx: Tx, ctx: Ctx, connectionId: string, kind: string, from: string, to: string) {
  const mappings = await tx.select().from(schema.channelMappings).where(eq(schema.channelMappings.connectionId, connectionId));
  if (kind === 'rates') {
    const rates = rowsOf<{ room_type_id: string; rate_plan_id: string; stay_date: string; amount_minor: number }>(
      await tx.execute(sql`SELECT room_type_id, rate_plan_id, stay_date, amount_minor FROM rate_days
        WHERE tenant_id = ${ctx.tenantId}::uuid AND stay_date >= ${from}::date AND stay_date < ${to}::date
          AND room_type_id = ANY(${sql.param(mappings.map((m) => m.roomTypeId))}::uuid[]) AND rate_plan_id = ANY(${sql.param(mappings.map((m) => m.ratePlanId))}::uuid[])`),
    );
    // One StayOps rate can go out under several provider plans: Aiosell has one plan per occupancy (dxac-s-ep, dxac-d-ep).
    return {
      rates: rates.flatMap((r) =>
        mappings
          .filter((m) => m.roomTypeId === r.room_type_id && m.ratePlanId === r.rate_plan_id)
          .map((m) => ({ externalRoomId: m.externalRoomId, externalRateId: m.externalRateId, date: String(r.stay_date).slice(0, 10), amountMinor: r.amount_minor })),
      ),
    };
  }
  const availability: Array<{ externalRoomId: string; date: string; available: number; stopSell: boolean }> = [];
  // Rooms left come from the same count as Today and the Calendar, so an overstaying guest's room is not offered.
  const [connection] = await tx.select({ propertyId: schema.channelConnections.propertyId }).from(schema.channelConnections).where(eq(schema.channelConnections.id, connectionId));
  const [closeState] = connection ? await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, connection.propertyId)) : [];
  const cells = connection && closeState ? await roomTypeOccupancyTx(tx, ctx, { propertyId: connection.propertyId, from, to, businessDate: closeState.businessDate, roomTypeIds: [...new Set(mappings.map((m) => m.roomTypeId))] }) : [];
  const seen = new Set<string>();
  for (const mapping of mappings) {
    if (seen.has(mapping.roomTypeId)) continue;
    seen.add(mapping.roomTypeId);
    const rows = rowsOf<{ stay_date: string; exceptions: number; restricted: number }>(
      await tx.execute(sql`
        SELECT d::date AS stay_date,
          (SELECT count(*) FROM allocation_exceptions e JOIN reservation_items i ON i.tenant_id = e.tenant_id AND i.id = e.item_id
            WHERE e.tenant_id = ${ctx.tenantId}::uuid AND e.status = 'open' AND e.kind IN ('oversale', 'fragmentation')
              AND i.room_type_id = ${mapping.roomTypeId}::uuid AND i.check_in <= d::date AND i.check_out > d::date) AS exceptions,
          (SELECT count(*) FROM sales_restrictions s JOIN product_resources w ON w.tenant_id = s.tenant_id AND w.product_id = s.whole_product_id
            JOIN rooms r ON r.tenant_id = w.tenant_id AND r.id = w.room_id
            WHERE s.tenant_id = ${ctx.tenantId}::uuid AND s.active AND r.room_type_id = ${mapping.roomTypeId}::uuid AND s.whole_product_id <> ${mapping.productId}::uuid
              AND s.from_date <= d::date AND s.to_date > d::date) AS restricted
        FROM generate_series(${from}::date, (${to}::date - 1)::date, interval '1 day') AS d`),
    );
    for (const r of rows) {
      const stop = r.exceptions > 0 || r.restricted > 0;
      const date = String(r.stay_date).slice(0, 10);
      const left = cells.find((c) => c.roomTypeId === mapping.roomTypeId && c.stayDate === date)?.available ?? 0;
      availability.push({ externalRoomId: mapping.externalRoomId, date, available: stop ? 0 : left, stopSell: stop });
    }
  }
  return { availability };
}

/** A connection as stored, including the provider's own reference for the hotel (`externalRef`). */
export type ChannelConnection = typeof schema.channelConnections.$inferSelect;

export async function dispatchPublications(ctx: Ctx, propertyId: string, adapterFor: (connection: ChannelConnection) => ChannelAdapter, limit = 25): Promise<number> {
  let sent = 0;
  for (let i = 0; i < limit; i++) {
    const claim = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const [p] = await tx
        .select()
        .from(schema.channelPublications)
        // A paused connection's queue waits for it. It must not stand in front of the others.
        .where(and(eq(schema.channelPublications.propertyId, propertyId), eq(schema.channelPublications.state, 'queued'), sql`${schema.channelPublications.connectionId} IN (SELECT id FROM channel_connections WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND state IN ('live', 'degraded'))`))
        .orderBy(asc(schema.channelPublications.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!p) return null;
      const [connection] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, p.connectionId));
      if (!connection) return null;
      const payload = p.payload as { from: string; to: string };
      const desired = await buildDesired(tx, ctx, connection.id, p.kind, payload.from, payload.to);
      await tx.update(schema.channelPublications).set({ attempts: sql`${schema.channelPublications.attempts} + 1`, state: 'unknown', updatedAt: ctx.clock.now() }).where(eq(schema.channelPublications.id, p.id));
      return { publication: p, connection, desired };
    });
    if (!claim) break;

    // Marked unknown before the call: a crash mid-send must not look like it never happened.
    let result: PublishResult;
    try {
      const adapter = adapterFor(claim.connection);
      result = claim.desired.rates ? await adapter.publishRates(claim.desired.rates) : await adapter.publishAvailability(claim.desired.availability ?? []);
    } catch (err) {
      result = { state: 'unknown', error: err instanceof Error ? err.message : 'Adapter error' };
    }

    await withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const now = ctx.clock.now();
      const refused = (result.state === 'accepted' || result.state === 'confirmed') && result.warnings?.length ? `Accepted, but the provider refused: ${result.warnings.join('; ')}` : null;
      const error = result.state === 'failed' || result.state === 'unknown' ? result.error : refused;
      const attempts = claim.publication.attempts + 1;
      const nextAttemptAt = result.state === 'failed' ? new Date(now.getTime() + BACKOFF_BASE_MS * 2 ** Math.min(attempts, 8) * (0.75 + Math.random() / 2)) : null;
      await tx
        .update(schema.channelPublications)
        .set({ state: result.state, lastError: error, nextAttemptAt, updatedAt: now })
        .where(and(eq(schema.channelPublications.id, claim.publication.id), ne(schema.channelPublications.state, 'superseded')));
      const ok = result.state === 'accepted' || result.state === 'confirmed';
      await tx
        .update(schema.channelConnections)
        .set(ok ? { lastSuccessAt: now, lastError: refused, state: 'live' } : { lastError: error, state: 'degraded' })
        .where(and(eq(schema.channelConnections.id, claim.connection.id), inArray(schema.channelConnections.state, [...PUBLISHABLE])));
    });
    sent++;
  }
  return sent;
}
