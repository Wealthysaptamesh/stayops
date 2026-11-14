import { randomUUID } from 'node:crypto';
import type { PaymentEvent, PaymentGatewayAdapter } from '@stayops/adapters';
import { schema, withTenant, type Tx } from '@stayops/db';
import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { closeFence } from '../close-fence';
import { conflict, DomainError, notFound } from '../errors';
import { lockFolio, recordPaymentTx } from '../folio';
import { releaseClaims } from '../inventory/allocator';
import { createHoldTx, releaseHold } from '../inventory/holds';
import { ACCOUNTS, postJournal } from '../ledger';
import { bookedReservations, openException } from '../distribution';
import { emit, audit, rowsOf } from '../support';
import { createReservationTx } from '../reservations';
import type { PricedNight } from '../quotes';

export interface DirectBookingStart {
  paymentIntentId: string;
  provider: string;
  simulated: boolean;
  providerOrderId: string;
  merchantRef: string;
  amountMinor: number;
  currency: string;
  holdId: string;
  holdExpiresAt: Date;
}

/** A quote is one purchase however many times it is submitted. Taken before any inventory lock. */
const lockQuote = (tx: Tx, quoteId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`quote:${quoteId}`}))`);

/** A visitor who has not paid yet, known only by a keyed hash of their address. */
export interface AnonymousVisitor {
  clientKey: string;
  maxActiveHolds: number;
  /** The part of the hotel that unpaid website holds may tie up at once, from 0 to 1. */
  maxShareOfRooms: number;
}

/**
 * Holding a room costs nothing, so unpaid holds are capped: per visitor, and for the hotel as a whole in case the
 * addresses are many. Each check comes before the room is taken, under a lock, so a burst cannot slip past. Desk holds do not count.
 */
async function assertMayHold(tx: Tx, ctx: Ctx, propertyId: string, visitor: AnonymousVisitor): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`anonymous-holds:${propertyId}`}))`);
  const [held] = rowsOf<{ all_holds: number; mine: number }>(
    await tx.execute(sql`SELECT count(*)::int AS all_holds, count(*) FILTER (WHERE client_key = ${visitor.clientKey})::int AS mine
      FROM inventory_holds WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid AND status = 'active' AND client_key IS NOT NULL AND expires_at > ${ctx.clock.now().toISOString()}::timestamptz`),
  );
  if ((held?.mine ?? 0) >= visitor.maxActiveHolds) throw new DomainError('too_many_holds', 'You already have rooms on hold. Please finish those bookings, or wait a few minutes for them to end.', 429);
  const [rooms] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM rooms WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid`));
  if ((held?.all_holds ?? 0) >= Math.max(1, Math.ceil((rooms?.n ?? 0) * visitor.maxShareOfRooms))) throw new DomainError('holds_busy', 'Many guests are booking right now. Please try again in a few minutes.', 429);
}

/**
 * Hold first, then ask the gateway for an order. A gateway failure releases the hold rather than stranding it.
 * A repeat submit continues the attempt under way, so a double click or the back button cannot take a second room.
 * A failed or lapsed attempt leaves the quote free to try again.
 */
export async function startDirectBooking(ctx: Ctx, input: { siteId: string; quoteId: string; guest: { fullName: string; phone?: string; email?: string }; gateway: PaymentGatewayAdapter; visitor?: AnonymousVisitor }): Promise<DirectBookingStart> {
  const { site, quote } = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(schema.sites).where(eq(schema.sites.id, input.siteId));
    if (!s) throw notFound('Site');
    const [q] = await tx.select().from(schema.quotes).where(and(eq(schema.quotes.id, input.quoteId), eq(schema.quotes.propertyId, s.propertyId)));
    if (!q) throw notFound('Quote');
    return { site: s, quote: q };
  });
  const started = (intent: typeof schema.paymentIntents.$inferSelect, holdExpiresAt: Date): DirectBookingStart => ({ paymentIntentId: intent.id, provider: intent.provider, simulated: input.gateway.simulated, providerOrderId: intent.providerOrderId, merchantRef: intent.merchantRef, amountMinor: intent.amountMinor, currency: intent.currency, holdId: intent.holdId as string, holdExpiresAt });

  const claim = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await lockQuote(tx, quote.id);
    const intents = await tx.select().from(schema.paymentIntents).where(eq(schema.paymentIntents.quoteId, quote.id)).orderBy(desc(schema.paymentIntents.createdAt));
    const paid = intents.find((i) => i.status !== 'created' && i.status !== 'failed');
    if (paid) {
      const [paidHold] = paid.holdId ? await tx.select({ expiresAt: schema.inventoryHolds.expiresAt }).from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, paid.holdId)) : [];
      return { existing: paid, expiresAt: paidHold?.expiresAt ?? ctx.clock.now() };
    }
    const [live] = await tx.select().from(schema.inventoryHolds).where(and(eq(schema.inventoryHolds.quoteId, quote.id), eq(schema.inventoryHolds.status, 'active'), gt(schema.inventoryHolds.expiresAt, ctx.clock.now())));
    if (!live) {
      if (input.visitor) await assertMayHold(tx, ctx, site.propertyId, input.visitor);
      return { hold: await createHoldTx(tx, ctx, { quoteId: quote.id, clientKey: input.visitor?.clientKey }), ours: true };
    }
    const open = intents.find((i) => i.status === 'created' && i.holdId === live.id);
    if (!open) return { hold: { id: live.id, expiresAt: live.expiresAt }, ours: false };
    // The guest may have come back to correct a typo. The latest details are the ones to book under.
    await tx.update(schema.paymentIntents).set({ guestDraft: input.guest }).where(eq(schema.paymentIntents.id, open.id));
    return { existing: open, expiresAt: live.expiresAt };
  });
  if (claim.existing) return started(claim.existing, claim.expiresAt);

  const { hold, ours } = claim;
  let providerOrderId: string;
  try {
    ({ providerOrderId } = await input.gateway.createOrder({ amountMinor: quote.totalMinor, currency: quote.currency, merchantRef: site.merchantRef, receipt: hold.id.slice(0, 8) }));
  } catch (err) {
    if (ours) await releaseHold(ctx, hold.id);
    throw err;
  }
  const intent = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await lockQuote(tx, quote.id);
    // A simultaneous submit may have got here first. Its order stands, and the spare one is never paid.
    const [already] = await tx.select().from(schema.paymentIntents).where(eq(schema.paymentIntents.holdId, hold.id));
    if (already) return already;
    const [row] = await tx
      .insert(schema.paymentIntents)
      .values({
        tenantId: ctx.tenantId,
        propertyId: site.propertyId,
        provider: input.gateway.provider,
        merchantRef: site.merchantRef,
        providerOrderId,
        quoteId: quote.id,
        holdId: hold.id,
        amountMinor: quote.totalMinor,
        currency: quote.currency,
        guestDraft: input.guest,
      })
      .returning();
    return row as typeof schema.paymentIntents.$inferSelect;
  });
  return started(intent, hold.expiresAt);
}

const isInventoryConflict = (e: unknown) => e instanceof DomainError && e.code === 'inventory_conflict';

export interface PaymentOutcome {
  outcome: 'confirmed' | 'paid_unallocated' | 'failed' | 'ignored';
  reservationCode?: string;
  duplicate?: boolean;
}

type InnerOutcome = PaymentOutcome | { mismatch: string };

async function confirmFromPayment(tx: Tx, ctx: Ctx, intent: typeof schema.paymentIntents.$inferSelect, event: PaymentEvent, businessDate: string): Promise<PaymentOutcome> {
  await lockQuote(tx, intent.quoteId as string);
  const [quote] = await tx.select().from(schema.quotes).where(eq(schema.quotes.id, intent.quoteId as string));
  if (!quote) throw notFound('Quote');
  const [hold] = intent.holdId ? await tx.select().from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, intent.holdId)).for('update') : [];
  const guest = intent.guestDraft as { fullName: string; phone?: string; email?: string };
  const holdLive = hold?.status === 'active' && hold.expiresAt > ctx.clock.now();
  const idempotencyKey = `payment:${event.providerPaymentId}`;

  // A lapsed attempt can still be paid after its retry was. That is real money, but the quote has already bought its stay.
  const [alreadyBought] = await tx.select({ id: schema.paymentIntents.id, reservationId: schema.paymentIntents.reservationId }).from(schema.paymentIntents).where(and(eq(schema.paymentIntents.quoteId, quote.id), eq(schema.paymentIntents.status, 'captured'), ne(schema.paymentIntents.id, intent.id)));
  if (alreadyBought) {
    if (holdLive) await releaseHoldTx(tx, ctx, hold);
    return strandPayment(tx, ctx, intent, event, businessDate, { reason: 'This price was already paid for under another order', cause: 'already_bought', booked: await bookedStay(tx, alreadyBought.reservationId) });
  }

  // With no live hold, try to take the room again at the agreed price. Either way the attempt is isolated: the money
  // has already moved, so nothing about the stay may roll the receipt back with it.
  let created;
  try {
    created = await tx.transaction((sp) =>
      holdLive
        ? createReservationTx(sp, ctx, { propertyId: intent.propertyId, source: 'website', guest, fromHold: { holdId: hold.id, quoteId: quote.id }, items: [], idempotencyKey })
        : createReservationTx(
            sp,
            ctx,
            {
              propertyId: intent.propertyId,
              source: 'website',
              guest,
              items: [{ productId: quote.productId, ratePlanId: quote.ratePlanId, checkIn: quote.checkIn, checkOut: quote.checkOut, adults: quote.adults, children: quote.children }],
              idempotencyKey,
            },
            { pricedNights: quote.breakdown as PricedNight[] },
          ),
    );
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    if (holdLive) await releaseHoldTx(tx, ctx, hold);
    return isInventoryConflict(err)
      ? strandPayment(tx, ctx, intent, event, businessDate, { reason: 'Paid after the room hold expired and no room remained', cause: 'no_room' })
      : strandPayment(tx, ctx, intent, event, businessDate, { reason: `Paid but the stay could not be confirmed: ${err.message}`, cause: 'not_confirmed' });
  }

  const folio = await lockFolio(tx, created.folioId);
  await recordPaymentTx(tx, ctx, { folio, method: 'gateway', amountMinor: event.amountMinor, businessDate, provider: intent.provider, providerPaymentId: event.providerPaymentId, paymentIntentId: intent.id, reference: event.providerOrderId });
  await tx.update(schema.paymentIntents).set({ status: 'captured', reservationId: created.reservationId }).where(eq(schema.paymentIntents.id, intent.id));
  return { outcome: 'confirmed', reservationCode: created.code };
}

async function releaseHoldTx(tx: Tx, ctx: Ctx, hold: typeof schema.inventoryHolds.$inferSelect): Promise<void> {
  await tx.update(schema.inventoryHolds).set({ status: 'released' }).where(and(eq(schema.inventoryHolds.id, hold.id), eq(schema.inventoryHolds.status, 'active')));
  await releaseClaims(tx, ctx, hold.propertyId, { type: 'hold', id: hold.id });
  await emit(tx, ctx, { propertyId: hold.propertyId, type: 'inventory.changed', aggregateId: hold.id, payload: { from: hold.fromDate, to: hold.toDate, productId: hold.productId } });
}

/**
 * Why money could not go on a stay. Only `no_room` and `not_confirmed` leave the guest without a booking. The other two
 * are extra payments from a guest who is booked, and staff must not tell that guest otherwise.
 */
export type StrandedPaymentCause = 'no_room' | 'not_confirmed' | 'second_payment' | 'already_bought';

/** Only a stay that still stands counts. A cancelled or no-show booking leaves the guest without one. */
async function bookedStay(tx: Tx, reservationId: string | null | undefined): Promise<{ id: string; code: string; status: string } | undefined> {
  if (!reservationId) return undefined;
  const [stay] = (await bookedReservations(tx, [{ detail: { bookedReservationId: reservationId } }])).values();
  return stay?.live ? { id: stay.id, code: stay.code, status: stay.status } : undefined;
}

/**
 * Money that cannot go on a stay. Recorded honestly, surfaced to staff and queued for refund. The exception names the
 * booking when the guest has one, with its status at that moment, so the record still says what was true when the money
 * arrived after the booking changes. It is kept in the detail rather than as the exception's reservation: the case is
 * about the money, and nothing that happens to the booking closes it.
 */
async function strandPayment(tx: Tx, ctx: Ctx, intent: typeof schema.paymentIntents.$inferSelect, event: PaymentEvent, businessDate: string, opts: { reason: string; cause: StrandedPaymentCause; booked?: { id: string; code: string; status: string }; keepIntentStatus?: boolean }): Promise<PaymentOutcome> {
  const paymentId = randomUUID();
  const journal = await postJournal(tx, ctx, {
    propertyId: intent.propertyId,
    postingKey: `payment:${paymentId}`,
    sourceType: 'payment',
    sourceId: paymentId,
    serviceDate: businessDate,
    businessDate,
    memo: 'Gateway capture with no room available',
    currency: intent.currency,
    lines: [
      { account: ACCOUNTS.gatewayClearing, debit: event.amountMinor },
      { account: ACCOUNTS.guestDeposits, credit: event.amountMinor },
    ],
  });
  await tx.insert(schema.payments).values({
    id: paymentId,
    tenantId: ctx.tenantId,
    propertyId: intent.propertyId,
    paymentIntentId: intent.id,
    method: 'gateway',
    provider: intent.provider,
    providerPaymentId: event.providerPaymentId,
    amountMinor: event.amountMinor,
    currency: intent.currency,
    businessDate,
    receivedAt: ctx.clock.now(),
    journalEntryId: journal.id,
    createdBy: ctx.actor,
  });
  await tx.insert(schema.refunds).values({ tenantId: ctx.tenantId, propertyId: intent.propertyId, paymentId, amountMinor: event.amountMinor, reason: opts.reason, approvedBy: 'system:payment-recovery' });
  if (!opts.keepIntentStatus) await tx.update(schema.paymentIntents).set({ status: 'paid_unallocated' }).where(eq(schema.paymentIntents.id, intent.id));
  await openException(tx, ctx, { propertyId: intent.propertyId, paymentIntentId: intent.id, kind: 'paid_unallocated', detail: { amountMinor: event.amountMinor, providerPaymentId: event.providerPaymentId, guest: (intent.guestDraft as { fullName?: string }).fullName, reason: opts.reason, cause: opts.cause, bookedReservationId: opts.booked?.id, bookedReservationCode: opts.booked?.code, bookedReservationStatus: opts.booked?.status } });
  return { outcome: 'paid_unallocated' };
}

/**
 * Applies a signature-verified event. Provider, merchant, amount and currency must all match the order, and only
 * this path can confirm a website booking. A browser redirect never does.
 */
export async function handlePaymentEvent(ctx: Ctx, event: PaymentEvent): Promise<PaymentOutcome> {
  const outcome = await withTenant(ctx.db, ctx.tenantId, async (tx): Promise<InnerOutcome> => {
    const [peek] = await tx.select({ id: schema.paymentIntents.id, propertyId: schema.paymentIntents.propertyId }).from(schema.paymentIntents).where(eq(schema.paymentIntents.providerOrderId, event.providerOrderId));
    if (!peek) throw notFound('Payment order');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [intent] = await tx.select().from(schema.paymentIntents).where(eq(schema.paymentIntents.id, peek.id)).for('update');
    if (!intent) throw notFound('Payment order');

    const problems = [
      intent.merchantRef !== event.merchantRef && 'merchant',
      intent.amountMinor !== event.amountMinor && 'amount',
      intent.currency !== event.currency && 'currency',
    ].filter(Boolean);
    if (problems.length) {
      await audit(tx, ctx, { propertyId: intent.propertyId, action: 'payment.rejected', entityType: 'payment_intent', entityId: intent.id, summary: { mismatched: problems, providerPaymentId: event.providerPaymentId } });
      return { mismatch: problems.join(', ') };
    }

    // A replay names a payment we already hold. A new payment ID on a paid order is real money and must be kept.
    if (event.type === 'payment.captured' && ['captured', 'paid_unallocated', 'refund_pending', 'refunded'].includes(intent.status)) {
      const [seen] = await tx.select({ id: schema.payments.id }).from(schema.payments).where(and(eq(schema.payments.paymentIntentId, intent.id), eq(schema.payments.providerPaymentId, event.providerPaymentId)));
      if (!seen) return strandPayment(tx, ctx, intent, event, businessDate, { reason: 'A second payment arrived for an order that was already paid', cause: 'second_payment', booked: intent.status === 'captured' ? await bookedStay(tx, intent.reservationId) : undefined, keepIntentStatus: true });
    }
    if (intent.status === 'captured') {
      const [r] = intent.reservationId ? await tx.select({ code: schema.reservations.code }).from(schema.reservations).where(eq(schema.reservations.id, intent.reservationId)) : [];
      return { outcome: 'confirmed', reservationCode: r?.code, duplicate: true };
    }
    if (intent.status === 'paid_unallocated' || intent.status === 'refund_pending' || intent.status === 'refunded') {
      return { outcome: 'paid_unallocated', duplicate: true };
    }
    if (event.type === 'payment.failed') {
      if (intent.status === 'created') {
        await tx.update(schema.paymentIntents).set({ status: 'failed' }).where(eq(schema.paymentIntents.id, intent.id));
        const [hold] = intent.holdId ? await tx.select().from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, intent.holdId)).for('update') : [];
        if (hold?.status === 'active') await releaseHoldTx(tx, ctx, hold);
      }
      return { outcome: 'failed' };
    }
    return confirmFromPayment(tx, ctx, intent, event, businessDate);
  });
  if ('mismatch' in outcome) throw conflict('payment_mismatch', `This payment does not match the order: ${outcome.mismatch}`);
  return outcome;
}

export type BookingState = 'awaiting_payment' | 'confirmed' | 'cancelled' | 'failed' | 'paid_unallocated';

/** What the confirmation page shows. It reads server state and cannot be advanced by reaching a URL. */
export async function getBookingStatus(ctx: Ctx, paymentIntentId: string, propertyId?: string): Promise<{ state: BookingState; reservationCode: string | null; amountMinor: number; currency: string; holdExpiresAt: Date | null }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [intent] = await tx.select().from(schema.paymentIntents).where(eq(schema.paymentIntents.id, paymentIntentId));
    if (!intent || (propertyId && intent.propertyId !== propertyId)) throw notFound('Booking');
    const [reservation] = intent.reservationId ? await tx.select({ code: schema.reservations.code, status: schema.reservations.status }).from(schema.reservations).where(eq(schema.reservations.id, intent.reservationId)) : [];
    const [hold] = intent.holdId ? await tx.select({ expiresAt: schema.inventoryHolds.expiresAt }).from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, intent.holdId)) : [];
    // The payment can be fine while the stay is gone, and the guest must be able to see that.
    const stayEnded = reservation?.status === 'cancelled' || reservation?.status === 'no_show';
    const state: BookingState = stayEnded ? 'cancelled' : intent.status === 'captured' ? 'confirmed' : intent.status === 'failed' ? 'failed' : intent.status === 'created' ? 'awaiting_payment' : 'paid_unallocated';
    return { state, reservationCode: reservation?.code ?? null, amountMinor: intent.amountMinor, currency: intent.currency, holdExpiresAt: hold?.expiresAt ?? null };
  });
}

/** Optional measurement. Without consent nothing is stored, and booking works exactly the same. */
export async function recordWebEvent(ctx: Ctx, input: { siteId: string; sessionId: string; kind: 'session' | 'search' | 'results' | 'checkout' | 'booking'; consent: boolean; campaign?: Record<string, string>; bookingRef?: string }): Promise<{ recorded: boolean }> {
  if (!input.consent) return { recorded: false };
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [site] = await tx.select({ propertyId: schema.sites.propertyId }).from(schema.sites).where(eq(schema.sites.id, input.siteId));
    if (!site) throw notFound('Site');
    await tx.insert(schema.webEvents).values({ tenantId: ctx.tenantId, propertyId: site.propertyId, siteId: input.siteId, sessionId: input.sessionId, kind: input.kind, bookingRef: input.bookingRef, campaign: input.campaign ?? {}, consent: true, at: ctx.clock.now() });
    return { recorded: true };
  });
}

export interface WebFunnel {
  sessions: number;
  searches: number;
  results: number;
  checkouts: number;
  confirmedBookings: number;
  /** Measured sessions are incomplete by design. Reports say so. */
  coverage: 'consented_sessions_only';
}

export async function webFunnel(ctx: Ctx, input: { siteId: string; from: string; to: string; source?: string; excludeSource?: string }): Promise<WebFunnel> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [r] = rowsOf<{ sessions: number; searches: number; results: number; checkouts: number; bookings: number }>(
      await tx.execute(sql`SELECT
        count(DISTINCT session_id) FILTER (WHERE kind = 'session') AS sessions,
        count(DISTINCT session_id) FILTER (WHERE kind = 'search') AS searches,
        count(DISTINCT session_id) FILTER (WHERE kind = 'results') AS results,
        count(DISTINCT session_id) FILTER (WHERE kind = 'checkout') AS checkouts,
        count(DISTINCT booking_ref) FILTER (WHERE kind = 'booking') AS bookings
        FROM web_events WHERE tenant_id = ${ctx.tenantId}::uuid AND site_id = ${input.siteId}::uuid
          AND at >= ${input.from}::date AND at < (${input.to}::date + 1)
          ${input.source ? sql`AND campaign ->> 'source' = ${input.source}` : sql``}
          ${input.excludeSource ? sql`AND coalesce(campaign ->> 'source', '') <> ${input.excludeSource}` : sql``}`),
    );
    return { sessions: r?.sessions ?? 0, searches: r?.searches ?? 0, results: r?.results ?? 0, checkouts: r?.checkouts ?? 0, confirmedBookings: r?.bookings ?? 0, coverage: 'consented_sessions_only' };
  });
}
