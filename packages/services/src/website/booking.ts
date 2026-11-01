import { randomUUID } from 'node:crypto';
import type { PaymentEvent, PaymentGatewayAdapter } from '@stayops/adapters';
import { schema, withTenant, type Tx } from '@stayops/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { closeFence } from '../close-fence';
import { conflict, DomainError, notFound } from '../errors';
import { lockFolio, recordPaymentTx } from '../folio';
import { releaseClaims } from '../inventory/allocator';
import { createHold, releaseHold } from '../inventory/holds';
import { ACCOUNTS, postJournal } from '../ledger';
import { openException } from '../distribution';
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

/** Hold first, then ask the gateway for an order. A gateway failure releases the hold rather than stranding it. */
export async function startDirectBooking(ctx: Ctx, input: { siteId: string; quoteId: string; guest: { fullName: string; phone?: string; email?: string }; gateway: PaymentGatewayAdapter }): Promise<DirectBookingStart> {
  const { site, quote } = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(schema.sites).where(eq(schema.sites.id, input.siteId));
    if (!s) throw notFound('Site');
    const [q] = await tx.select().from(schema.quotes).where(and(eq(schema.quotes.id, input.quoteId), eq(schema.quotes.propertyId, s.propertyId)));
    if (!q) throw notFound('Quote');
    return { site: s, quote: q };
  });
  const hold = await createHold(ctx, { quoteId: quote.id });
  let providerOrderId: string;
  try {
    ({ providerOrderId } = await input.gateway.createOrder({ amountMinor: quote.totalMinor, currency: quote.currency, merchantRef: site.merchantRef, receipt: hold.id.slice(0, 8) }));
  } catch (err) {
    await releaseHold(ctx, hold.id);
    throw err;
  }
  const paymentIntentId = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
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
      .returning({ id: schema.paymentIntents.id });
    return row?.id as string;
  });
  return { paymentIntentId, provider: input.gateway.provider, simulated: input.gateway.simulated, providerOrderId, merchantRef: site.merchantRef, amountMinor: quote.totalMinor, currency: quote.currency, holdId: hold.id, holdExpiresAt: hold.expiresAt };
}

const isInventoryConflict = (e: unknown) => e instanceof DomainError && e.code === 'inventory_conflict';

export interface PaymentOutcome {
  outcome: 'confirmed' | 'paid_unallocated' | 'failed' | 'ignored';
  reservationCode?: string;
  duplicate?: boolean;
}

type InnerOutcome = PaymentOutcome | { mismatch: string };

async function confirmFromPayment(tx: Tx, ctx: Ctx, intent: typeof schema.paymentIntents.$inferSelect, event: PaymentEvent, businessDate: string): Promise<PaymentOutcome> {
  const [quote] = await tx.select().from(schema.quotes).where(eq(schema.quotes.id, intent.quoteId as string));
  if (!quote) throw notFound('Quote');
  const [hold] = intent.holdId ? await tx.select().from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, intent.holdId)).for('update') : [];
  const guest = intent.guestDraft as { fullName: string; phone?: string; email?: string };
  const holdLive = hold?.status === 'active' && hold.expiresAt > ctx.clock.now();
  const idempotencyKey = `payment:${event.providerPaymentId}`;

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
    return strandPayment(tx, ctx, intent, event, businessDate, { reason: isInventoryConflict(err) ? 'Paid after the room hold expired and no room remained' : `Paid but the stay could not be confirmed: ${err.message}` });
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

/** Money without a room. Recorded honestly, surfaced to staff and queued for refund; the guest is not told they are booked. */
async function strandPayment(tx: Tx, ctx: Ctx, intent: typeof schema.paymentIntents.$inferSelect, event: PaymentEvent, businessDate: string, opts: { reason: string; keepIntentStatus?: boolean }): Promise<PaymentOutcome> {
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
  await openException(tx, ctx, { propertyId: intent.propertyId, paymentIntentId: intent.id, kind: 'paid_unallocated', detail: { amountMinor: event.amountMinor, providerPaymentId: event.providerPaymentId, guest: (intent.guestDraft as { fullName?: string }).fullName, reason: opts.reason } });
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
      if (!seen) return strandPayment(tx, ctx, intent, event, businessDate, { reason: 'A second payment arrived for an order that was already paid', keepIntentStatus: true });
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

export type BookingState = 'awaiting_payment' | 'confirmed' | 'failed' | 'paid_unallocated';

/** What the confirmation page shows. It reads server state and cannot be advanced by reaching a URL. */
export async function getBookingStatus(ctx: Ctx, paymentIntentId: string, propertyId?: string): Promise<{ state: BookingState; reservationCode: string | null; amountMinor: number; currency: string; holdExpiresAt: Date | null }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [intent] = await tx.select().from(schema.paymentIntents).where(eq(schema.paymentIntents.id, paymentIntentId));
    if (!intent || (propertyId && intent.propertyId !== propertyId)) throw notFound('Booking');
    const [reservation] = intent.reservationId ? await tx.select({ code: schema.reservations.code }).from(schema.reservations).where(eq(schema.reservations.id, intent.reservationId)) : [];
    const [hold] = intent.holdId ? await tx.select({ expiresAt: schema.inventoryHolds.expiresAt }).from(schema.inventoryHolds).where(eq(schema.inventoryHolds.id, intent.holdId)) : [];
    const state: BookingState = intent.status === 'captured' ? 'confirmed' : intent.status === 'failed' ? 'failed' : intent.status === 'created' ? 'awaiting_payment' : 'paid_unallocated';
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

export async function webFunnel(ctx: Ctx, input: { siteId: string; from: string; to: string }): Promise<WebFunnel> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [r] = rowsOf<{ sessions: number; searches: number; results: number; checkouts: number; bookings: number }>(
      await tx.execute(sql`SELECT
        count(DISTINCT session_id) FILTER (WHERE kind = 'session') AS sessions,
        count(DISTINCT session_id) FILTER (WHERE kind = 'search') AS searches,
        count(DISTINCT session_id) FILTER (WHERE kind = 'results') AS results,
        count(DISTINCT session_id) FILTER (WHERE kind = 'checkout') AS checkouts,
        count(DISTINCT booking_ref) FILTER (WHERE kind = 'booking') AS bookings
        FROM web_events WHERE tenant_id = ${ctx.tenantId}::uuid AND site_id = ${input.siteId}::uuid
          AND at >= ${input.from}::date AND at < (${input.to}::date + 1)`),
    );
    return { sessions: r?.sessions ?? 0, searches: r?.searches ?? 0, results: r?.results ?? 0, checkouts: r?.checkouts ?? 0, confirmedBookings: r?.bookings ?? 0, coverage: 'consented_sessions_only' };
  });
}
