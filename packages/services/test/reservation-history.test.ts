import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { eq } from 'drizzle-orm';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { activateConnection, addChannelMapping, createConnection, ingestChannelEvent, listExceptions, type ExceptionView } from '../src/distribution';
import { getFolio } from '../src/folio';
import { createQuote } from '../src/quotes';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { checkIn, checkOut } from '../src/stay';
import { getToday } from '../src/views';
import { getBookingStatus, handlePaymentEvent, startDirectBooking } from '../src/website/booking';
import { createSite } from '../src/website/sites';

/**
 * Reservation history. A case records what happened when it happened. What has happened to the booking since is
 * shown beside that record, never written over it, and never closes a case that still needs a person.
 */
afterAll(closeTestDb);

const gateway = new SimulatedPaymentGateway('test-simulator-secret');

type Booking = Awaited<ReturnType<typeof startDirectBooking>>;
type Stranded = { cause?: string; amountMinor?: number; guest?: string; bookedReservationId?: string; bookedReservationCode?: string; bookedReservationStatus?: string };

async function website(h: TestHotel) {
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: {} });
  return async (from: string, to: string, guest = { fullName: 'Web Guest', email: 'guest@example.test' }): Promise<Booking> => {
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: from, checkOut: to, adults: 2, children: 0 });
    return startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest, gateway });
  };
}

const capture = (b: Booking, providerPaymentId: string) => ({ type: 'payment.captured' as const, providerPaymentId, providerOrderId: b.providerOrderId, merchantRef: b.merchantRef, amountMinor: b.amountMinor, currency: b.currency });

async function byCode(h: TestHotel, code: string) {
  const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select({ id: schema.reservations.id }).from(schema.reservations).where(eq(schema.reservations.code, code)));
  return getReservation(h.ctx, r!.id);
}

async function cancel(h: TestHotel, code: string, noShow = false) {
  const r = await byCode(h, code);
  await cancelReservation(h.ctx, { reservationId: r.id, expectedVersion: r.version, reason: noShow ? 'Did not arrive' : 'Guest asked', noShow });
}

const exceptions = (h: TestHotel, status?: 'open' | 'resolved') => listExceptions(h.ctx, { propertyId: h.propertyId, status });
const paidCases = async (h: TestHotel, status?: 'open' | 'resolved') => (await exceptions(h, status)).filter((e) => e.kind === 'paid_unallocated');
const detailOf = (e: ExceptionView | undefined) => e?.detail as Stranded;

const TABLES = ['reservations', 'payments', 'refunds', 'journal_entries', 'allocation_exceptions', 'audit_log', 'outbox_events'] as const;
async function counts(h: TestHotel): Promise<Record<(typeof TABLES)[number], number>> {
  const out = {} as Record<(typeof TABLES)[number], number>;
  for (const t of TABLES) out[t] = (await testAdmin().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [h.tenantId])).rows[0]!.n;
  return out;
}

async function channel(h: TestHotel) {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'STD', externalRateId: 'P' });
  await activateConnection(h.ctx, c.id);
  return (ref: string, revision: number, kind: 'new' | 'modified' | 'cancelled', stay: Record<string, unknown> = {}, eventKey = key()) =>
    ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey, externalReservationId: ref, sourceRevision: revision, kind, stay: { externalRoomId: 'STD', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 1, children: 0, guestName: 'OTA Guest', nightlyMinor: 400_000, ...stay } });
}

describe('an exception keeps its history when the booking changes', () => {
  it('a channel message that could not be applied stays open and unchanged after staff cancel the booking', async () => {
    const h = await makeHotel();
    const send = await channel(h);
    const booked = await send('OTA-1', 1, 'new');
    await send('OTA-1', 2, 'modified', { externalRoomId: 'DLX' });
    const [before] = (await exceptions(h, 'open')).filter((e) => e.kind === 'intake_failed');
    expect(before?.reservationId).toBe(booked.reservationId);

    const r = await getReservation(h.ctx, booked.reservationId as string);
    await cancelReservation(h.ctx, { reservationId: r.id, expectedVersion: r.version, reason: 'Guest asked the desk' });

    const [after] = (await exceptions(h, 'open')).filter((e) => e.kind === 'intake_failed');
    expect(after?.id).toBe(before?.id);
    expect(after?.detail).toEqual(before?.detail);
    expect(after?.reservationCode).toBe(r.code);
    expect(after?.reservationStatus).toBe('cancelled');
  });

  it('a room case closed by a cancellation keeps what it recorded and says why it closed', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const send = await channel(h);
    await send('FULL-1', 1, 'new');
    const over = await send('FULL-2', 1, 'new');
    const [before] = (await exceptions(h, 'open')).filter((e) => e.kind === 'oversale');
    expect(before?.reservationId).toBe(over.reservationId);

    const r = await getReservation(h.ctx, over.reservationId as string);
    await cancelReservation(h.ctx, { reservationId: r.id, expectedVersion: r.version, reason: 'Guest moved to a partner hotel' });

    const [after] = (await exceptions(h)).filter((e) => e.id === before?.id);
    expect(after?.status).toBe('resolved');
    expect(after?.detail).toEqual(before?.detail);
    expect(after?.reservationCode).toBe(r.code);
    expect(after?.resolution).toMatch(/cancelled: Guest moved to a partner hotel/);
  });

  it('an extra payment still reads as one after the booking is cancelled, with the cancellation shown beside it', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const b = await book('2026-11-10', '2026-11-12');
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_one'));
    await handlePaymentEvent(h.ctx, capture(b, 'pay_two'));
    const [paid] = await paidCases(h, 'open');
    expect(detailOf(paid).bookedReservationStatus).toBe('confirmed');
    expect(paid?.summary.title).toBe('Extra payment to refund');

    await cancel(h, first.reservationCode as string);

    const [now] = await paidCases(h, 'open');
    expect(now?.detail).toEqual(paid?.detail);
    expect(detailOf(now).bookedReservationStatus).toBe('confirmed');
    expect(now?.bookedReservation).toMatchObject({ code: first.reservationCode, status: 'cancelled', live: false });
    expect(now?.summary.title).toBe('Extra payment to refund');
    expect(now?.summary.now).toContain(first.reservationCode as string);
    expect(now?.summary.now).toMatch(/cancelled/);
    expect(now?.summary.now).not.toMatch(/is booked/);
  });
});

describe('a cancelled booking takes no new payment', () => {
  it('a capture after cancellation is kept off the cancelled stay and its bill', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const b = await book('2026-11-10', '2026-11-12');
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_before'));
    await cancel(h, first.reservationCode as string);
    const r = await byCode(h, first.reservationCode as string);
    const billBefore = await getFolio(h.ctx, r.folioIds[0]!);

    expect((await handlePaymentEvent(h.ctx, capture(b, 'pay_after'))).outcome).toBe('paid_unallocated');

    const billAfter = await getFolio(h.ctx, r.folioIds[0]!);
    expect(billAfter.paymentsMinor).toBe(billBefore.paymentsMinor);
    const { rows } = await testAdmin().query<{ folio_id: string | null }>(`SELECT folio_id FROM payments WHERE tenant_id = $1 AND provider_payment_id = 'pay_after'`, [h.tenantId]);
    expect(rows).toEqual([{ folio_id: null }]);
    const [paid] = await paidCases(h, 'open');
    expect(detailOf(paid).bookedReservationId).toBeUndefined();
    expect(paid?.summary.title).not.toBe('Extra payment to refund');
    expect((await getBookingStatus(h.ctx, b.paymentIntentId)).state).toBe('cancelled');
  });

  it('the original capture delivered again after cancellation changes nothing', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const b = await book('2026-11-10', '2026-11-12');
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_first'));
    await cancel(h, first.reservationCode as string);
    const before = await counts(h);

    expect((await handlePaymentEvent(h.ctx, capture(b, 'pay_first'))).duplicate).toBe(true);

    expect(await counts(h)).toEqual(before);
    expect((await byCode(h, first.reservationCode as string)).status).toBe('cancelled');
  });
});

describe('a refund case is not closed by what happens to the booking', () => {
  it('cancellation, a no-show and a checkout of the booked stay all leave its refund case open and unchanged', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const book = await website(h);
    const stays = { cancelled: await book('2026-11-10', '2026-11-12'), noShow: await book('2026-11-14', '2026-11-15'), departed: await book('2026-11-02', '2026-11-03') };
    const codes: Record<string, string> = {};
    for (const [name, b] of Object.entries(stays)) {
      codes[name] = (await handlePaymentEvent(h.ctx, capture(b, `pay_${name}_1`))).reservationCode as string;
      await handlePaymentEvent(h.ctx, capture(b, `pay_${name}_2`));
    }
    const before = await paidCases(h, 'open');
    expect(before).toHaveLength(3);

    await cancel(h, codes.cancelled!);
    await cancel(h, codes.noShow!, true);
    const departing = await byCode(h, codes.departed!);
    await checkIn(h.ctx, { reservationId: departing.id, expectedVersion: departing.version, canOverride: false });
    h.clock.set('2026-11-03T02:00:00Z');
    const inHouse = await byCode(h, codes.departed!);
    await checkOut(h.ctx, { reservationId: inHouse.id, expectedVersion: inHouse.version, disposition: 'settled' });
    expect((await byCode(h, codes.departed!)).status).toBe('checked_out');

    const after = await paidCases(h, 'open');
    expect(after.map((e) => e.id).sort()).toEqual(before.map((e) => e.id).sort());
    for (const e of after) expect(e.detail).toEqual(before.find((x) => x.id === e.id)?.detail);
    const statuses = Object.fromEntries(after.map((e) => [e.bookedReservation?.code, e.bookedReservation?.status]));
    expect(statuses).toEqual({ [codes.cancelled!]: 'cancelled', [codes.noShow!]: 'no_show', [codes.departed!]: 'checked_out' });
    const { rows } = await testAdmin().query<{ status: string }>(`SELECT status FROM refunds WHERE tenant_id = $1`, [h.tenantId]);
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);
  });
});

describe('a guest with several bookings', () => {
  it('an extra payment belongs to the booking it was paid for, not to the same guest\'s other booking', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const guest = { fullName: 'Asha Rao', email: 'asha@example.test' };
    const a = await book('2026-11-10', '2026-11-12', guest);
    const b = await book('2026-11-20', '2026-11-21', guest);
    const codeA = (await handlePaymentEvent(h.ctx, capture(a, 'pay_a'))).reservationCode as string;
    const codeB = (await handlePaymentEvent(h.ctx, capture(b, 'pay_b'))).reservationCode as string;
    await handlePaymentEvent(h.ctx, capture(a, 'pay_a_again'));

    const [paid] = await paidCases(h, 'open');
    expect(detailOf(paid).bookedReservationCode).toBe(codeA);
    const [resA, resB] = [await byCode(h, codeA), await byCode(h, codeB)];
    expect((await getFolio(h.ctx, resA.folioIds[0]!)).paymentsMinor).toBe(a.amountMinor);
    expect((await getFolio(h.ctx, resB.folioIds[0]!)).paymentsMinor).toBe(b.amountMinor);

    await cancel(h, codeB);
    const [afterB] = await paidCases(h, 'open');
    expect(afterB?.bookedReservation).toMatchObject({ code: codeA, live: true });

    await cancel(h, codeA);
    const [afterA] = await paidCases(h, 'open');
    expect(afterA?.bookedReservation).toMatchObject({ code: codeA, status: 'cancelled' });
  });
});

describe('the Today board and the exceptions page agree', () => {
  it('every open case has the same title and the same booking status on both', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const send = await channel(h);
    const ota = await send('OTA-9', 1, 'new');
    await send('OTA-9', 2, 'modified', { externalRoomId: 'DLX' });
    const otaRes = await getReservation(h.ctx, ota.reservationId as string);
    await cancelReservation(h.ctx, { reservationId: otaRes.id, expectedVersion: otaRes.version, reason: 'Guest asked the desk' });
    // A new channel booking that could not be applied has no reservation and no payment.
    await send('NOMAP-9', 1, 'new', { externalRoomId: 'DLX' });

    const book = await website(h);
    const live = await book('2026-11-14', '2026-11-15');
    await handlePaymentEvent(h.ctx, capture(live, 'pay_live_1'));
    await handlePaymentEvent(h.ctx, capture(live, 'pay_live_2'));
    const ended = await book('2026-11-16', '2026-11-17');
    const endedCode = (await handlePaymentEvent(h.ctx, capture(ended, 'pay_ended_1'))).reservationCode as string;
    await handlePaymentEvent(h.ctx, capture(ended, 'pay_ended_2'));
    await cancel(h, endedCode);
    const late = await book('2026-11-18', '2026-11-19');
    h.clock.advanceMinutes(15);
    for (let i = 0; i < 3; i++) await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: `Desk ${i}` }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-18', checkOut: '2026-11-19', adults: 1, children: 0 }], idempotencyKey: key() });
    await handlePaymentEvent(h.ctx, capture(late, 'pay_late'));

    const page = await exceptions(h, 'open');
    expect(page.map((e) => e.kind).sort()).toEqual(['intake_failed', 'intake_failed', 'paid_unallocated', 'paid_unallocated', 'paid_unallocated']);
    const today = (await getToday(h.ctx, h.propertyId)).attention.filter((a) => a.kind === 'allocation_exception');
    const read = (items: Array<{ title: string; detail: string }>) => items.map((i) => `${i.title} | ${i.detail}`).sort();
    expect(read(today)).toEqual(read(page.map((e) => ({ title: e.summary.title, detail: e.summary.now }))));
    expect(today.find((a) => a.detail.includes(endedCode))?.detail).toMatch(/cancelled/);
    expect(today.find((a) => a.detail.includes(otaRes.code))?.detail).toMatch(/cancelled/);
    expect(today.filter((a) => a.detail === 'A guest has paid and needs a refund or a room').map((a) => a.title)).toEqual(['Payment received with no room']);
  });
});

describe('a repeated event leaves one record', () => {
  it('a payment notice delivered three times records one payment, one booking and one history', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const b = await book('2026-11-10', '2026-11-12');
    await handlePaymentEvent(h.ctx, capture(b, 'pay_once'));
    const once = await counts(h);
    await handlePaymentEvent(h.ctx, capture(b, 'pay_once'));
    await handlePaymentEvent(h.ctx, capture(b, 'pay_once'));
    expect(await counts(h)).toEqual(once);
  });

  it('an extra payment delivered twice opens one case and queues one refund', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const book = await website(h);
    const b = await book('2026-11-10', '2026-11-12');
    await handlePaymentEvent(h.ctx, capture(b, 'pay_one'));
    await handlePaymentEvent(h.ctx, capture(b, 'pay_extra'));
    const once = await counts(h);
    await handlePaymentEvent(h.ctx, capture(b, 'pay_extra'));
    expect(await counts(h)).toEqual(once);
    expect(await paidCases(h, 'open')).toHaveLength(1);
  });

  it('a channel booking delivered twice makes one reservation and one case', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const send = await channel(h);
    await send('TAKEN-1', 1, 'new');
    const eventKey = key();
    await send('OVER-1', 1, 'new', {}, eventKey);
    const once = await counts(h);
    await send('OVER-1', 1, 'new', {}, eventKey);
    await send('OVER-1', 1, 'new');
    expect(await counts(h)).toEqual(once);
    expect((await exceptions(h, 'open')).map((e) => e.kind)).toEqual(['oversale']);
  });

  it('the same booking submitted twice is one order', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: {} });
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0 });
    const submit = () => startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web Guest' }, gateway });
    const first = await submit();
    const once = await counts(h);
    const again = await submit();
    expect(again.providerOrderId).toBe(first.providerOrderId);
    expect(await counts(h)).toEqual(once);
  });
});
