// GST is the owner's configuration: registered with a GSTIN and room slabs, or explicitly not registered. Until the
// owner chooses, room charges are refused, so tax is never zero by accident.
import { readFileSync } from 'node:fs';
import { withTenant } from '@stayops/db';
import { computeTax, selectTaxRule } from '@stayops/domain';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { loadTaxRules } from '../src/quotes';
import { createReservation } from '../src/reservations';
import { checkIn, checkOut } from '../src/stay';
import { getTaxSettings, setTaxSettings, validateSlabs } from '../src/tax-settings';

afterAll(closeTestDb);

const GSTIN = '27AAPFU0939F1ZV';
const SLABS = [
  { fromMinor: 0, belowMinor: 750_000, rateBp: 500, note: 'GST 5%, no input tax credit' },
  { fromMinor: 750_000, belowMinor: null, rateBp: 1800 },
];

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

const roomTax = async (h: TestHotel, date: string, nightlyMinor: number) => {
  const rules = await withTenant(h.ctx.db, h.ctx.tenantId, (tx) => loadTaxRules(tx, h.ctx, h.propertyId));
  const rule = selectTaxRule(rules, 'room', date, nightlyMinor);
  return rule ? computeTax(nightlyMinor, rule).taxMinor : null;
};

describe('GST settings', () => {
  it('taxes each night by its tariff: below ₹7,500 at 5%, from ₹7,500 at 18%, split CGST and SGST', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const settings = await setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'registered', gstin: GSTIN.toLowerCase(), roomSlabs: SLABS });
    expect(settings).toMatchObject({ gstStatus: 'registered', gstin: GSTIN });
    expect(settings.roomSlabs.map((s) => [s.fromMinor, s.belowMinor, s.rateBp])).toEqual([[0, 750_000, 500], [750_000, null, 1800]]);
    expect(await roomTax(h, '2026-11-02', 749_900)).toBe(37_495);
    expect(await roomTax(h, '2026-11-02', 750_000)).toBe(135_000);
  });

  it('keeps the earlier rate for nights before the change: nothing priced or posted is rewritten', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const before = await roomTax(h, '2026-10-30', 500_000);
    await setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'registered', gstin: GSTIN, roomSlabs: SLABS });
    expect(await roomTax(h, '2026-10-30', 500_000)).toBe(before);
    expect(await roomTax(h, '2026-11-02', 500_000)).toBe(25_000);
  });

  it('records "not GST registered" as an explicit zero rate', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const settings = await setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'not_registered' });
    expect(settings.gstStatus).toBe('not_registered');
    expect(await roomTax(h, '2026-11-02', 900_000)).toBe(0);
  });

  it('refuses a GSTIN that is not 15 characters in the right shape, and slabs with a gap', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    expect(await errorCode(setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'registered', gstin: '27AAPFU0939F1Z', roomSlabs: SLABS }))).toBe('gstin_invalid');
    expect(await errorCode(setTaxSettings(h.ctx, { propertyId: h.propertyId, gstStatus: 'registered', gstin: GSTIN, roomSlabs: [{ fromMinor: 0, belowMinor: 700_000, rateBp: 500 }, { fromMinor: 750_000, belowMinor: null, rateBp: 1800 }] }))).toBe('tax_slabs_invalid');
    expect(validateSlabs([{ fromMinor: 0, belowMinor: 750_000, rateBp: 500 }])).toBe('The last rate must have no upper limit.');
    expect((await getTaxSettings(h.ctx, h.propertyId)).gstStatus).toBe('registered');
  });

  it('refuses to post room charges until the owner has set up GST', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Asha Rao', phone: '+919800000001' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 2, children: 0 }], idempotencyKey: key() });
    const inHouse = await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await testAdmin().query(`UPDATE properties SET gst_status = 'unset' WHERE id = $1`, [h.propertyId]);
    expect(await errorCode(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: inHouse.version, disposition: 'transfer_to_ar' }))).toBe('tax_not_configured');
  });

  it('migration 0009 keeps what existing room rules say: a rate above zero means registered', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    await testAdmin().query(`UPDATE properties SET gst_status = 'unset' WHERE id = $1`, [h.propertyId]);
    const migration = readFileSync(new URL('../../db/migrations/0009_property_gst_status.sql', import.meta.url), 'utf8').split('--> statement-breakpoint');
    for (const statement of migration) await testAdmin().query(statement);
    expect((await getTaxSettings(h.ctx, h.propertyId)).gstStatus).toBe('registered');
  });
});
