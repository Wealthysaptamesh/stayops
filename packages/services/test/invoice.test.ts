// GST invoices: one per checkout, numbered in sequence, never changed, with the hotel's and the guest's GSTIN, SAC 9963,
// the tax on each line, and a PDF rendered from the stored snapshot.
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { collectPayment, getFolio, getInvoicePdf } from '../src/folio';
import { createReservation, getReservation } from '../src/reservations';
import { checkIn, checkOut, checkoutPreview } from '../src/stay';
import { setTaxSettings } from '../src/tax-settings';

afterAll(closeTestDb);

const HOTEL_GSTIN = '27AAPFU0939F1ZV';
const GUEST_GSTIN = '29AAACB1234C1Z5';

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

/** Books one night, checks in, pays the bill and checks out the next morning. */
async function stayAndLeave(h: TestHotel, buyerGstin?: string) {
  h.clock.set('2026-11-02T10:00:00+05:30');
  const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Asha Rao', phone: '+919800000001' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 2, children: 0 }], idempotencyKey: key() });
  await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
  h.clock.set('2026-11-03T07:30:00+05:30');
  const current = await getReservation(h.ctx, r.reservationId);
  // The night posts at checkout, so the amount due comes from the checkout preview.
  const pay = async () => {
    const due = (await checkoutPreview(h.ctx, r.reservationId)).balanceDueMinor;
    if (due > 0) await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: due, idempotencyKey: key() });
  };
  return { r, current, pay, checkout: () => checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled', ...(buyerGstin !== undefined ? { buyerGstin } : {}) }) };
}

describe('GST invoices', () => {
  it('prints both GSTINs, SAC 9963 and the CGST and SGST on each line', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'registered', gstin: HOTEL_GSTIN, roomSlabs: [{ fromMinor: 0, belowMinor: 750_000, rateBp: 500 }, { fromMinor: 750_000, belowMinor: null, rateBp: 1800 }] });
    const stay = await stayAndLeave(h, GUEST_GSTIN.toLowerCase());
    await stay.pay();
    await stay.checkout();
    const [invoice] = (await getFolio(h.ctx, stay.r.folioId)).invoices;
    const snap = invoice!.snapshot as { seller: { taxRegistration: string }; buyer: { gstin: string }; sac: string; lines: Array<{ sac: string; tax: Array<{ code: string; rateBp: number }> }>; taxSplit: Record<string, number> };
    expect(snap.seller.taxRegistration).toBe(HOTEL_GSTIN);
    expect(snap.buyer.gstin).toBe(GUEST_GSTIN);
    expect(snap.sac).toBe('9963');
    expect(snap.lines[0]).toMatchObject({ sac: '9963' });
    expect(snap.lines[0]!.tax.map((t) => [t.code, t.rateBp])).toEqual([['CGST', 250], ['SGST', 250]]);
    expect(Object.keys(snap.taxSplit).sort()).toEqual(['CGST', 'SGST']);
  });

  it('numbers invoices in sequence per property', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const first = await stayAndLeave(h);
    await first.pay();
    await first.checkout();
    const second = await stayAndLeave(h);
    await second.pay();
    await second.checkout();
    const numbers = [...(await getFolio(h.ctx, first.r.folioId)).invoices, ...(await getFolio(h.ctx, second.r.folioId)).invoices].map((i) => i.number);
    expect(numbers).toEqual(['INV-000001', 'INV-000002']);
  });

  it("refuses a guest GSTIN that is not the right shape, and leaves the guest checked in", async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const stay = await stayAndLeave(h, '29AAACB1234');
    await stay.pay();
    expect(await errorCode(stay.checkout())).toBe('gstin_invalid');
    expect((await getReservation(h.ctx, stay.r.reservationId)).status).toBe('checked_in');
  });

  it('downloads as a PDF rendered from the stored invoice', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const stay = await stayAndLeave(h);
    await stay.pay();
    await stay.checkout();
    const [invoice] = (await getFolio(h.ctx, stay.r.folioId)).invoices;
    const { filename, pdf } = await getInvoicePdf(h.ctx, invoice!.id);
    const text = pdf.toString('latin1');
    expect(filename).toBe(`${invoice!.number}.pdf`);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('TAX INVOICE');
    expect(text).toContain(invoice!.number);
    expect(text).toContain('SAC: 9963');
    // The cross-reference offset points at the xref table, so PDF readers can open it.
    const start = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(start, start + 4)).toBe('xref');
  });
});
