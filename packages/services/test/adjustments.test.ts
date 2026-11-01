import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { adjustCharge, correctNightlyRate, issueCreditNote, reverseCharge } from '../src/adjustments';
import { collectPayment, completeRefund, getFolio, postAddon, requestRefund } from '../src/folio';
import { ledgerBalances, trialBalance } from '../src/ledger';
import { checkIn, checkOut } from '../src/stay';
import { createReservation, getReservation } from '../src/reservations';
import { runDayClose, getCloseSnapshot } from '../src/day-close';
import { salesReport } from '../src/reports';

afterAll(closeTestDb);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

const nightly = 336_000;

async function inHouse(h: TestHotel, checkOutDate = '2026-11-04') {
  const r = await createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'walk_in',
    guest: { fullName: 'Kiran Shah' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: checkOutDate, adults: 2, children: 0 }],
    idempotencyKey: key(),
  });
  await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
  return r;
}

describe('T22 schedule correction', () => {
  it('correcting a night not yet posted changes the schedule and posts nothing', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const d = await getReservation(h.ctx, r.reservationId);
    await correctNightlyRate(h.ctx, { itemId: d.items[0]!.id, serviceDate: '2026-11-03', netMinor: 200_000, reason: 'Agreed discount' });
    const after = await getReservation(h.ctx, r.reservationId);
    expect(after.items[0]!.schedule.find((s) => s.serviceDate === '2026-11-03')).toMatchObject({ netMinor: 200_000, taxMinor: 24_000, grossMinor: 224_000, status: 'scheduled' });
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(0);
  });

  it('correcting a posted night posts only the difference, linked to the original, never a second full charge', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const d = await getReservation(h.ctx, r.reservationId);
    await correctNightlyRate(h.ctx, { itemId: d.items[0]!.id, serviceDate: '2026-11-02', netMinor: 200_000, reason: 'Rate entered wrongly' });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.charges).toHaveLength(2);
    const adjustment = f.charges.find((c) => c.kind === 'adjustment');
    expect(adjustment).toMatchObject({ serviceDate: '2026-11-02', netMinor: -100_000, taxMinor: -12_000, grossMinor: -112_000, businessDate: '2026-11-03' });
    expect(f.chargesMinor).toBe(224_000);
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['4000']).toBe(-200_000);
    const tb = await trialBalance(h.ctx, h.propertyId);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
  });

  it('the closed snapshot for the original date is untouched and reports trace the correction', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const before = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    const d = await getReservation(h.ctx, r.reservationId);
    await correctNightlyRate(h.ctx, { itemId: d.items[0]!.id, serviceDate: '2026-11-02', netMinor: 200_000, reason: 'Rate entered wrongly' });
    expect(await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02')).toEqual(before);
    const report = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(report.recognizedRoomRevenueNetMinor).toBe(200_000);
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(report.recognizedRoomRevenueNetMinor).toBe(-(ledger['4000'] as number));
  });

  it('after a correction, close still does not charge that night again', async () => {
    const h = await makeHotel();
    const r = await inHouse(h, '2026-11-03');
    const d = await getReservation(h.ctx, r.reservationId);
    await correctNightlyRate(h.ctx, { itemId: d.items[0]!.id, serviceDate: '2026-11-02', netMinor: 250_000, reason: 'Agreed rate' });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.charges).toHaveLength(1);
    expect(f.charges[0]).toMatchObject({ netMinor: 250_000, kind: 'room' });
  });

  it('refuses a correction with no reason, a cancelled night, and a non-positive rate', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const d = await getReservation(h.ctx, r.reservationId);
    const itemId = d.items[0]!.id;
    await expect(code(correctNightlyRate(h.ctx, { itemId, serviceDate: '2026-11-02', netMinor: 100, reason: ' ' }))).resolves.toBe('reason_required');
    await expect(code(correctNightlyRate(h.ctx, { itemId, serviceDate: '2026-11-02', netMinor: 0, reason: 'x' }))).resolves.toBe('invalid_amount');
    await expect(code(correctNightlyRate(h.ctx, { itemId, serviceDate: '2026-11-09', netMinor: 100, reason: 'x' }))).resolves.toBe('not_found');
  });
});

describe('charge corrections', () => {
  async function withAddon(h: TestHotel) {
    const r = await inHouse(h);
    const sourceLineId = randomUUID();
    const posted = await postAddon(h.ctx, { folioId: r.folioId, sourceLineId, description: 'Laundry', netMinor: 100_000, serviceDate: '2026-11-02' });
    return { r, chargeId: posted.chargeId as string };
  }

  it('a reversal offsets the charge once, keeps the original and replays safely', async () => {
    const h = await makeHotel();
    const { r, chargeId } = await withAddon(h);
    await reverseCharge(h.ctx, { chargeId, reason: 'Charged to the wrong room' });
    await reverseCharge(h.ctx, { chargeId, reason: 'Charged to the wrong room' });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.charges).toHaveLength(2);
    expect(f.chargesMinor).toBe(0);
    expect((await ledgerBalances(h.ctx, h.propertyId))['4010'] ?? 0).toBe(0);
  });

  it('a partial adjustment posts a delta and cannot reduce a charge below zero', async () => {
    const h = await makeHotel();
    const { r, chargeId } = await withAddon(h);
    await adjustCharge(h.ctx, { chargeId, deltaNetMinor: -40_000, reason: 'Goodwill', idempotencyKey: key() });
    expect((await getFolio(h.ctx, r.folioId)).chargesMinor).toBe(118_000 - 47_200);
    await expect(code(adjustCharge(h.ctx, { chargeId, deltaNetMinor: -70_000, reason: 'Too much', idempotencyKey: key() }))).resolves.toBe('adjustment_exceeds_charge');
  });

  it('replaying the same adjustment key does not adjust twice', async () => {
    const h = await makeHotel();
    const { r, chargeId } = await withAddon(h);
    const k = key();
    await adjustCharge(h.ctx, { chargeId, deltaNetMinor: -10_000, reason: 'Goodwill', idempotencyKey: k });
    await adjustCharge(h.ctx, { chargeId, deltaNetMinor: -10_000, reason: 'Goodwill', idempotencyKey: k });
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(2);
  });

  it('reducing an already paid charge releases the payment back to credit, without a second cash entry', async () => {
    const h = await makeHotel();
    const { r, chargeId } = await withAddon(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 118_000, idempotencyKey: key() });
    expect((await getFolio(h.ctx, r.folioId))).toMatchObject({ balanceMinor: 0, unallocatedMinor: 0 });
    await reverseCharge(h.ctx, { chargeId, reason: 'Wrong room' });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f).toMatchObject({ balanceMinor: -118_000, unallocatedMinor: 118_000 });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1010']).toBe(118_000);
    expect(ledger['2100']).toBe(-118_000);
    expect(ledger['1100'] ?? 0).toBe(0);
  });

  it('refuses to correct a bill that is final', async () => {
    const h = await makeHotel();
    const { r, chargeId } = await withAddon(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly * 2 + 118_000, idempotencyKey: key() });
    const d = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: d.version, disposition: 'settled', departure: '2026-11-04' });
    await expect(code(reverseCharge(h.ctx, { chargeId, reason: 'x' }))).resolves.toBe('folio_closed');
  });
});

describe('credit notes', () => {
  async function checkedOut(h: TestHotel) {
    const r = await inHouse(h, '2026-11-03');
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
    const d = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: d.version, disposition: 'settled', departure: '2026-11-03' });
    return r;
  }

  it('corrects a final invoice with a linked credit note, leaving the invoice unchanged', async () => {
    const h = await makeHotel();
    const r = await checkedOut(h);
    const before = await getFolio(h.ctx, r.folioId);
    const invoice = before.invoices[0]!;
    const note = await issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 100_000, reason: 'Service complaint', idempotencyKey: key() });
    expect(note.number).toBe('CN-000001');
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.invoices).toHaveLength(2);
    expect(f.invoices[0]).toMatchObject({ number: invoice.number, totalMinor: invoice.totalMinor });
    expect(f.invoices[1]).toMatchObject({ kind: 'credit_note', totalMinor: -112_000 });
    expect(f.balanceMinor).toBe(-112_000);
    expect((await ledgerBalances(h.ctx, h.propertyId))['4000']).toBe(-200_000);
  });

  it('the credit can then be refunded through the normal guarded path', async () => {
    const h = await makeHotel();
    const r = await checkedOut(h);
    const invoice = (await getFolio(h.ctx, r.folioId)).invoices[0]!;
    await issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 100_000, reason: 'Service complaint', idempotencyKey: key() });
    const paymentId = (await getFolio(h.ctx, r.folioId)).payments[0]!.id;
    const refund = await requestRefund(h.ctx, { paymentId, amountMinor: 112_000, reason: 'Service complaint' });
    await completeRefund(h.ctx, { refundId: refund.id });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.balanceMinor).toBe(0);
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(nightly - 112_000);
  });

  it('cannot credit more than was invoiced, and replay does not credit twice', async () => {
    const h = await makeHotel();
    const r = await checkedOut(h);
    const invoice = (await getFolio(h.ctx, r.folioId)).invoices[0]!;
    await expect(code(issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 300_001, reason: 'x', idempotencyKey: key() }))).resolves.toBe('credit_exceeds_invoice');
    const k = key();
    await issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 100_000, reason: 'x', idempotencyKey: k });
    await issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 100_000, reason: 'x', idempotencyKey: k });
    expect((await getFolio(h.ctx, r.folioId)).invoices).toHaveLength(2);
    await expect(code(issueCreditNote(h.ctx, { invoiceId: invoice.id, netMinor: 250_000, reason: 'x', idempotencyKey: key() }))).resolves.toBe('credit_exceeds_invoice');
  });
});
