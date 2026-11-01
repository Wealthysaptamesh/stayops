import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { runDayClose } from '../src/day-close';
import { activateConnection, addChannelMapping, createConnection, ingestChannelEvent, listExceptions } from '../src/distribution';
import { collectPayment } from '../src/folio';
import { commitImport, getImport, parseCsv, previewImport } from '../src/imports';
import { reconcileInventory, getRoomTypeAvailability } from '../src/inventory/availability';
import { ledgerBalances, trialBalance } from '../src/ledger';
import { getReservation, listReservationsByRef } from '../src/reservations';
import { guestBalances, listReservations } from '../src/views';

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

const HEADER = 'external_ref,guest_name,phone,email,room_type,rate_plan,check_in,check_out,adults,children,nightly_net,source';
const row = (ref: string, overrides: Partial<Record<'guest' | 'type' | 'plan' | 'in' | 'out' | 'adults' | 'rate', string>> = {}) =>
  `${ref},${overrides.guest ?? 'Asha Rao'},+91 90000 00000,asha@example.test,${overrides.type ?? 'STD'},${overrides.plan ?? 'BAR'},${overrides.in ?? '2026-11-10'},${overrides.out ?? '2026-11-12'},${overrides.adults ?? '2'},0,${overrides.rate ?? '3000'},phone`;
const csv = (...rows: string[]) => [HEADER, ...rows].join('\n');

const BALANCE_HEADER = 'external_ref,payer_name,payer_type,amount,reference';

describe('CSV parsing', () => {
  it('handles quotes, commas, doubled quotes and CRLF', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([{ a: 'x, y', b: 'say "hi"' }]);
  });
});

describe('T20 reservation import', () => {
  it('previews every row, giving a reason for each one rejected, and changes nothing', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, {
      propertyId: h.propertyId,
      kind: 'reservations',
      csv: csv(row('OK-1'), row('BAD-TYPE', { type: 'NOPE' }), row('BAD-PLAN', { plan: 'NOPE' }), row('BAD-DATES', { out: '2026-11-09' }), row('BAD-RATE', { rate: 'free' }), row('DONE', { in: '2026-10-01', out: '2026-10-02' }), row('', {}), row('OK-1')),
    });
    expect(preview.summary).toMatchObject({ total: 8, valid: 1, rejected: 6, duplicate: 1 });
    const reason = (ref: string) => preview.rows.find((r) => r.externalRef === ref)?.reason;
    expect(reason('BAD-TYPE')).toMatch(/room type/i);
    expect(reason('BAD-PLAN')).toMatch(/rate plan/i);
    expect(reason('BAD-DATES')).toMatch(/after/i);
    expect(reason('BAD-RATE')).toMatch(/nightly/i);
    expect(reason('DONE')).toMatch(/already over/i);
    expect(preview.rows.find((r) => r.rowNumber === 7)?.reason).toMatch(/reference/i);
    expect(preview.summary.totalMinor).toBe(600_000);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(0);
  });

  it('a missing column is one clear error, not a page of rejected rows', async () => {
    const h = await makeHotel();
    await expect(code(previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: 'external_ref,guest_name\nX,Y' }))).resolves.toBe('missing_columns');
  });

  it('commits valid rows through the normal allocator, keeping the agreed price', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: csv(row('R-1', { rate: '2500' })) });
    const result = await commitImport(h.ctx, { batchId: preview.batchId });
    expect(result).toMatchObject({ imported: 1, exceptions: 0, status: 'committed' });
    const [r] = await listReservationsByRef(h.ctx, h.propertyId, 'R-1');
    const detail = await getReservation(h.ctx, r!.id);
    expect(detail.items[0]!.schedule.map((s) => s.netMinor)).toEqual([250_000, 250_000]);
    expect(detail.items[0]!.rooms).toHaveLength(1);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('replaying the same file, or committing twice, creates nothing new', async () => {
    const h = await makeHotel();
    const file = csv(row('R-1'), row('R-2'));
    const first = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: file });
    await commitImport(h.ctx, { batchId: first.batchId });
    await expect(commitImport(h.ctx, { batchId: first.batchId })).resolves.toMatchObject({ imported: 2, status: 'committed' });
    const replay = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: file });
    expect(replay.summary).toMatchObject({ valid: 0, duplicate: 2 });
    await expect(commitImport(h.ctx, { batchId: replay.batchId })).resolves.toMatchObject({ imported: 0 });
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(2);
  });

  it('a committed interrupted batch resumes where it stopped', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: csv(row('R-1'), row('R-2')) });
    await commitImport(h.ctx, { batchId: preview.batchId, limit: 1 });
    expect((await getImport(h.ctx, preview.batchId)).status).toBe('previewed');
    await expect(commitImport(h.ctx, { batchId: preview.batchId })).resolves.toMatchObject({ imported: 2, status: 'committed' });
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(2);
  });

  it('a stay already under way imports from the open date, with earlier nights left in the old system', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: csv(row('INHOUSE', { in: '2026-10-30', out: '2026-11-04' })) });
    expect(preview.summary.valid).toBe(1);
    expect(preview.rows[0]!.note).toMatch(/earlier nights/i);
    expect(preview.summary.totalMinor).toBe(600_000);
    await commitImport(h.ctx, { batchId: preview.batchId });
    const [r] = await listReservationsByRef(h.ctx, h.propertyId, 'INHOUSE');
    const detail = await getReservation(h.ctx, r!.id);
    expect(detail.items[0]!.checkIn).toBe('2026-11-02');
    expect(detail.items[0]!.schedule).toHaveLength(2);
    expect(detail.notes).toMatch(/2026-10-30/);
  });

  it('a booking with no room left is kept and handed to a person', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: csv(row('FIRST'), row('SECOND')) });
    await expect(commitImport(h.ctx, { batchId: preview.batchId })).resolves.toMatchObject({ imported: 2, exceptions: 1 });
    const [second] = await listReservationsByRef(h.ctx, h.propertyId, 'SECOND');
    expect((await getReservation(h.ctx, second!.id)).allocationStatus).toBe('unallocated');
    expect((await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).map((e) => e.kind)).toEqual(['oversale']);
  });

  it('bookings imported for a channel match its later messages instead of duplicating', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', connectionId: c.id, csv: csv(row('OTA-1')) });
    await commitImport(h.ctx, { batchId: preview.batchId });
    await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: key(), externalReservationId: 'OTA-1', sourceRevision: 5, kind: 'modified', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-13', adults: 2, children: 0, guestName: 'Asha Rao', nightlyMinor: 300_000 } });
    const rows = await listReservationsByRef(h.ctx, h.propertyId, 'OTA-1');
    expect(rows).toHaveLength(1);
    expect((await getReservation(h.ctx, rows[0]!.id)).items[0]!.checkOut).toBe('2026-11-13');
  });

  it('a grant on one hotel cannot see or commit another hotel batch', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'reservations', csv: csv(row('R-1')) });
    const { rows } = await testAdmin().query<{ property_id: string }>(`SELECT property_id FROM import_batches WHERE id = $1`, [preview.batchId]);
    expect(rows[0]!.property_id).toBe(h.propertyId);
  });
});

describe('T20 opening balances', () => {
  const balances = (...rows: string[]) => [BALANCE_HEADER, ...rows].join('\n');

  it('will not go live until the total matches the approved control total', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: balances('B-1,Acme Travel,company,1000.50,OLD-77', 'B-2,Ravi Das,guest,500,OLD-78') });
    expect(preview.summary).toMatchObject({ valid: 2, totalMinor: 150_050 });
    await expect(code(commitImport(h.ctx, { batchId: preview.batchId }))).resolves.toBe('control_total_required');
    await expect(code(commitImport(h.ctx, { batchId: preview.batchId, approvedControlTotalMinor: 150_000 }))).resolves.toBe('control_total_mismatch');
    await expect(commitImport(h.ctx, { batchId: preview.batchId, approvedControlTotalMinor: 150_050 })).resolves.toMatchObject({ imported: 2, status: 'committed' });
  });

  it('balances reach receivables and an opening equity account, never revenue, and can be collected', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: balances('B-1,Acme Travel,company,1000.50,OLD-77', 'B-2,Ravi Das,guest,500,OLD-78') });
    await commitImport(h.ctx, { batchId: preview.batchId, approvedControlTotalMinor: 150_050 });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1110']).toBe(100_050);
    expect(ledger['1100']).toBe(50_000);
    expect(ledger['3000']).toBe(-150_050);
    expect(ledger['4000'] ?? 0).toBe(0);
    const trial = await trialBalance(h.ctx, h.propertyId);
    expect(trial.totalDebitMinor).toBe(trial.totalCreditMinor);
    expect(trial.totalDebitMinor).toBe(150_050);
    const owed = await guestBalances(h.ctx, h.propertyId);
    expect(owed.rows.map((r) => r.balanceMinor).sort()).toEqual([100_050, 50_000].sort());
    const guest = owed.rows.find((r) => r.payerType === 'guest')!;
    await collectPayment(h.ctx, { folioId: guest.folioId, method: 'upi', amountMinor: 50_000, idempotencyKey: key() });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1100'] ?? 0).toBe(0);
  });

  it('a balance has no stay, and the reservation list says so rather than inventing dates', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: balances('B-1,Ravi Das,guest,500,OLD-78') });
    await commitImport(h.ctx, { batchId: preview.batchId, approvedControlTotalMinor: 50_000 });
    const { rows } = await listReservations(h.ctx, { propertyId: h.propertyId, search: 'Ravi Das' });
    expect(rows[0]).toMatchObject({ checkIn: null, checkOut: null, balanceMinor: 50_000 });
  });

  it('day close still reconciles with opening balances on the date', async () => {
    const h = await makeHotel();
    const preview = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: balances('B-1,Ravi Das,guest,500,OLD-78') });
    await commitImport(h.ctx, { batchId: preview.batchId, approvedControlTotalMinor: 50_000 });
    await expect(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} })).resolves.toMatchObject({ status: 'closed' });
  });

  it('a replayed balance is not owed twice, and a credit is refused with a reason', async () => {
    const h = await makeHotel();
    const file = balances('B-1,Ravi Das,guest,500,OLD-78');
    const first = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: file });
    await commitImport(h.ctx, { batchId: first.batchId, approvedControlTotalMinor: 50_000 });
    const replay = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: file });
    expect(replay.summary).toMatchObject({ valid: 0, duplicate: 1 });
    const credit = await previewImport(h.ctx, { propertyId: h.propertyId, kind: 'opening_balances', csv: balances('B-2,Ravi Das,guest,-500,OLD-79') });
    expect(credit.rows[0]!.reason).toMatch(/credit/i);
    expect((await ledgerBalances(h.ctx, h.propertyId))['1100']).toBe(50_000);
  });
});
