import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { getCalendar, getToday, guestBalances, listReservations } from '../src/views';
import { salesReport } from '../src/reports';
import { createMaintenanceBlock } from '../src/inventory/maintenance';
import { addLinkedProduct } from '../src/inventory/linked';
import { checkIn, checkOut } from '../src/stay';
import { collectPayment, postAddon } from '../src/folio';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { createHold } from '../src/inventory/holds';
import { createQuote } from '../src/quotes';
import { markRoomCondition } from '../src/housekeeping';
import { runDayClose } from '../src/day-close';
import { ledgerBalances } from '../src/ledger';
import { createExpense, decideExpense } from '../src/expenses';
import { activateConnection, addChannelMapping, createConnection, dispatchPublications, ingestChannelEvent, queueRates } from '../src/distribution';
import { SimulatedChannelAdapter } from '@stayops/adapters';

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

const book = (h: TestHotel, checkInDate: string, checkOutDate: string, extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Asha Rao', phone: '+919800000001' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: checkInDate, checkOut: checkOutDate, adults: 2, children: 0 }],
    idempotencyKey: key(),
    ...extra,
  });

describe('the reservation list', () => {
  it('shows the newest booking first, by when it was made in StayOps', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    h.clock.set('2026-11-02T09:00:00+05:30');
    const older = await book(h, '2026-11-10', '2026-11-11');
    h.clock.set('2026-11-02T11:00:00+05:30');
    const newer = await book(h, '2026-11-12', '2026-11-13');
    const { rows } = await listReservations(h.ctx, { propertyId: h.propertyId });
    expect(rows.map((r) => r.code).slice(0, 2)).toEqual([newer.code, older.code]);
  });
});

describe('today', () => {
  it('counts physical rooms, arrivals and departures for the open date', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const staying = await book(h, '2026-11-02', '2026-11-04');
    await checkIn(h.ctx, { reservationId: staying.reservationId, expectedVersion: staying.version, canOverride: false });
    await book(h, '2026-11-02', '2026-11-03');
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: h.roomTypes.STD!.roomIds[3] as string, from: '2026-11-02', to: '2026-11-03', reason: 'Paint' });
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.businessDate).toBe('2026-11-02');
    expect(t.rooms).toMatchObject({ total: 4, outOfOrder: 1, occupied: 1, available: 1 });
    expect(t.arrivals).toHaveLength(2);
    expect(t.arrivals.filter((a) => a.status === 'confirmed')).toHaveLength(1);
    expect(t.departures).toHaveLength(0);
  });

  it('orders attention items by urgency: a dirty room due for arrival before a balance', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const r = await book(h, '2026-11-02', '2026-11-03');
    const d = await getReservation(h.ctx, r.reservationId);
    await markRoomCondition(h.ctx, { roomId: d.items[0]!.rooms[0]!.id, condition: 'dirty' });
    const inHouse = await book(h, '2026-11-02', '2026-11-03');
    const detail = await getReservation(h.ctx, inHouse.reservationId);
    await checkIn(h.ctx, { reservationId: inHouse.reservationId, expectedVersion: detail.version, canOverride: false });
    await postAddon(h.ctx, { folioId: inHouse.folioId, sourceLineId: randomUUID(), description: 'Dinner', netMinor: 100_000, serviceDate: '2026-11-02' });
    const t = await getToday(h.ctx, h.propertyId);
    const kinds = t.attention.map((a) => a.kind);
    expect(kinds).toContain('room_not_ready_for_arrival');
    expect(kinds).toContain('balance_due');
    expect(kinds.indexOf('room_not_ready_for_arrival')).toBeLessThan(kinds.indexOf('balance_due'));
    const dirty = t.attention.find((a) => a.kind === 'room_not_ready_for_arrival');
    expect(dirty?.href).toContain(r.reservationId);
  });

  it('occupied means guests in house now, including those leaving today', async () => {
    const h = await makeHotel({ rooms: { STD: 3 }, businessDate: '2026-11-01' });
    const leavingTomorrow = await book(h, '2026-11-01', '2026-11-02');
    await checkIn(h.ctx, { reservationId: leavingTomorrow.reservationId, expectedVersion: leavingTomorrow.version, canOverride: false });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-01', waivers: { unresolved_departures: 'x' } });
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.businessDate).toBe('2026-11-02');
    expect(t.departures.map((d) => d.status)).toEqual(['checked_in']);
    expect(t.rooms.occupied).toBe(1);
    expect(t.inHouse).toBe(1);
    // A guest still in house takes their room until they check out, even on their departure day.
    expect(t.rooms.available).toBe(2);
  });

  it('keeps the attention list short: many balances become one summary line', async () => {
    const h = await makeHotel({ rooms: { STD: 12 } });
    for (let i = 0; i < 10; i++) {
      const r = await book(h, '2026-11-02', '2026-11-03');
      await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
      await postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Dinner', netMinor: 10_000, serviceDate: '2026-11-02' });
    }
    const t = await getToday(h.ctx, h.propertyId);
    const individual = t.attention.filter((a) => a.kind === 'balance_due');
    const summary = t.attention.filter((a) => a.kind === 'balances_summary');
    expect(individual.length).toBeLessThanOrEqual(3);
    expect(summary).toHaveLength(1);
    expect(summary[0]!.title).toContain('7');
    expect(summary[0]!.href).toBe('/finance/balances');
  });

  it('many overdue departures become one summary line after the first few', async () => {
    const h = await makeHotel({ rooms: { STD: 8 }, businessDate: '2026-11-01' });
    for (let i = 0; i < 6; i++) {
      const r = await book(h, '2026-11-01', '2026-11-02');
      await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    }
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-01', waivers: {} });
    h.clock.set('2026-11-03T06:30:00Z');
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: { unresolved_departures: 'x' } });
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.attention.filter((a) => a.kind === 'overdue_departure')).toHaveLength(3);
    const summary = t.attention.find((a) => a.kind === 'overdue_summary');
    expect(summary?.title).toContain('3');
    expect(summary?.href).toBe('/reservations?status=checked_in');
  });

  it('collections due is what is owed on posted charges', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const r = await book(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Dinner', netMinor: 100_000, serviceDate: '2026-11-02' });
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.collectionsDueMinor).toBe(118_000);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 118_000, idempotencyKey: key() });
    expect((await getToday(h.ctx, h.propertyId)).collectionsDueMinor).toBe(0);
  });

  it('shows a failed channel update as a problem rather than a green tick', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Simulated OTA' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    const adapter = new SimulatedChannelAdapter();
    adapter.failNext('Provider timeout');
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.attention.find((a) => a.kind === 'channel_update_failed')).toBeDefined();
    expect(t.connections[0]).toMatchObject({ state: 'degraded', simulated: true });
  });

  it('surfaces an allocation exception first', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    const stay = { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 };
    await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: 'a', externalReservationId: 'A', sourceRevision: 1, kind: 'new', stay });
    await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: 'b', externalReservationId: 'B', sourceRevision: 1, kind: 'new', stay });
    const t = await getToday(h.ctx, h.propertyId);
    expect(t.attention[0]).toMatchObject({ kind: 'allocation_exception', severity: 'critical' });
  });

  it('is empty, not broken, for a quiet hotel', async () => {
    const h = await makeHotel();
    const t = await getToday(h.ctx, h.propertyId);
    expect(t).toMatchObject({ arrivals: [], departures: [], attention: [], collectionsDueMinor: 0 });
  });
});

describe('calendar', () => {
  it('returns rooms, stays with labelled source and status, holds, maintenance, rates and counts', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const [r1, r2, r3] = h.roomTypes.STD!.roomIds as [string, string, string];
    const r = await book(h, '2026-11-10', '2026-11-12', { items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0, roomId: r1 }] });
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: r2, from: '2026-11-11', to: '2026-11-12', reason: 'Paint' });
    const q = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 });
    await createHold(h.ctx, { quoteId: q.id });
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-13' });
    expect(cal.dates).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(cal.roomTypes[0]!.rooms.map((x) => x.id).sort()).toEqual([r1, r2, r3].sort());
    const stay = cal.bars.find((b) => b.kind === 'reservation');
    expect(stay).toMatchObject({ roomId: r1, from: '2026-11-10', to: '2026-11-12', source: 'phone', status: 'confirmed', reservationId: r.reservationId, label: 'Asha Rao' });
    expect(cal.bars.find((b) => b.kind === 'maintenance')).toMatchObject({ roomId: r2, from: '2026-11-11', to: '2026-11-12', label: 'Paint' });
    expect(cal.bars.find((b) => b.kind === 'hold')).toBeDefined();
    expect(cal.days['2026-11-11']![h.roomTypes.STD!.id]).toMatchObject({ capacity: 3, outOfOrder: 1, committed: 1, available: 1 });
    expect(cal.rates[h.roomTypes.STD!.id]!['2026-11-10']).toBe(300_000);
  });

  it('shows no expired hold', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const q = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 });
    await createHold(h.ctx, { quoteId: q.id });
    h.clock.advanceMinutes(20);
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    expect(cal.bars.filter((b) => b.kind === 'hold')).toEqual([]);
  });

  it('counts physical rooms, never virtual listings', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'SUITE', name: 'Suite', kind: 'fixed_combination', roomIds: h.roomTypes.STD!.roomIds });
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    expect(cal.days['2026-11-10']![h.roomTypes.STD!.id]).toMatchObject({ capacity: 2, available: 2 });
  });

  it('keeps cancelled reservations off the grid', async () => {
    const h = await makeHotel();
    const r = await book(h, '2026-11-10', '2026-11-12');
    await cancelReservation(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, reason: 'Changed' });
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-13' });
    expect(cal.bars.filter((b) => b.kind === 'reservation')).toEqual([]);
  });

  it('rejects an unbounded range', async () => {
    const h = await makeHotel();
    await expect(code(getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-01-01', to: '2027-01-01' }))).resolves.toBe('range_too_large');
  });

  it('merges adjacent room-night claims into one continuous bar', async () => {
    const h = await makeHotel();
    await book(h, '2026-11-10', '2026-11-15');
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-08', to: '2026-11-20' });
    expect(cal.bars.filter((b) => b.kind === 'reservation')).toHaveLength(1);
  });
});

describe('reservation list', () => {
  it('searches by guest and code, filters by status, and is bounded', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const a = await book(h, '2026-11-10', '2026-11-11', { guest: { fullName: 'Priya Iyer' } });
    await book(h, '2026-11-12', '2026-11-13', { guest: { fullName: 'Rohan Das' } });
    expect((await listReservations(h.ctx, { propertyId: h.propertyId, search: 'priya' })).rows.map((r) => r.id)).toEqual([a.reservationId]);
    expect((await listReservations(h.ctx, { propertyId: h.propertyId, search: a.code })).rows.map((r) => r.id)).toEqual([a.reservationId]);
    expect((await listReservations(h.ctx, { propertyId: h.propertyId, status: 'cancelled' })).rows).toEqual([]);
    expect((await listReservations(h.ctx, { propertyId: h.propertyId, limit: 1 })).rows).toHaveLength(1);
  });

  it('treats search text as data, not SQL', async () => {
    const h = await makeHotel();
    await book(h, '2026-11-10', '2026-11-11');
    const result = await listReservations(h.ctx, { propertyId: h.propertyId, search: `'; DROP TABLE reservations; --` });
    expect(result.rows).toEqual([]);
    expect((await listReservations(h.ctx, { propertyId: h.propertyId })).rows).toHaveLength(1);
  });
});

describe('guest balances', () => {
  it('shows who owes the money and why', async () => {
    const h = await makeHotel();
    const { createCompany } = await import('../src/companies');
    const company = await createCompany(h.ctx, { name: 'Acme Travel', kind: 'company' });
    const r = await book(h, '2026-11-02', '2026-11-03', { payerType: 'company', companyId: company.id });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const d = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: d.version, disposition: 'transfer_to_ar', departure: '2026-11-03' });
    const b = await guestBalances(h.ctx, h.propertyId);
    expect(b.rows[0]).toMatchObject({ payerType: 'company', payerName: 'Acme Travel', balanceMinor: 336_000, reservationCode: r.code, ageDays: 0 });
    expect(b.totalByPayer.company).toBe(336_000);
  });
});

describe('T12/F13 sales report', () => {
  it('keeps booked revenue, recognized revenue and collections as separate figures', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    // Booked today for later: booked revenue yes, recognized no.
    await book(h, '2026-11-20', '2026-11-21');
    const staying = await book(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: staying.reservationId, expectedVersion: staying.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: staying.folioId, method: 'upi', amountMinor: 50_000, idempotencyKey: key() });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.bookedRevenueNetMinor).toBe(600_000);
    expect(r.recognizedRoomRevenueNetMinor).toBe(300_000);
    expect(r.collectionsNetMinor).toBe(50_000);
    expect(r.occupiedRoomNights).toBe(1);
    expect(r.availableRoomNights).toBe(3);
    expect(r.occupancyBp).toBe(3333);
    expect(r.adrMinor).toBe(300_000);
    expect(r.revparMinor).toBe(100_000);
  });

  it('recognized revenue ties to the ledger', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const staying = await book(h, '2026-11-02', '2026-11-04');
    await checkIn(h.ctx, { reservationId: staying.reservationId, expectedVersion: staying.version, canOverride: false });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    h.clock.set('2026-11-03T17:00:00Z');
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-03', waivers: { unresolved_departures: 'x' } });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-04' });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(r.recognizedRoomRevenueNetMinor).toBe(-(ledger['4000'] as number));
  });

  it('cancelling a booking leaves no false net sale', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const a = await book(h, '2026-11-20', '2026-11-21');
    await book(h, '2026-11-20', '2026-11-21');
    await cancelReservation(h.ctx, { reservationId: a.reservationId, expectedVersion: a.version, reason: 'Changed' });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.bookedRevenueNetMinor).toBe(300_000);
    expect(r.cancelledBookedNetMinor).toBe(300_000);
    expect(r.cancellationRateBp).toBe(5000);
  });

  it('returns N/A for occupancy when no rooms were available', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: h.roomTypes.STD!.roomIds[0] as string, from: '2026-11-02', to: '2026-11-03', reason: 'Closed' });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.availableRoomNights).toBe(0);
    expect(r.occupancyBp).toBeNull();
    expect(r.revparMinor).toBeNull();
  });

  it('a buyout counts every physical room night, not one', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const whole = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'WHOLE', name: 'Whole', kind: 'buyout', roomIds: h.roomTypes.STD!.roomIds });
    const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Group' }, items: [{ productId: whole, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 4, children: 0 }], idempotencyKey: key() });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const report = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(report.occupiedRoomNights).toBe(2);
    expect(report.occupancyBp).toBe(10000);
  });

  it('operational profit labels what it leaves out', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const staying = await book(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: staying.reservationId, expectedVersion: staying.version, canOverride: false });
    const e = await createExpense(h.ctx, { propertyId: h.propertyId, category: 'Utilities', description: 'Diesel', netMinor: 100_000, paidVia: 'bank' });
    await decideExpense(h.ctx, { expenseId: e.id, approve: true });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.expensesMinor).toBe(100_000);
    expect(r.operationalProfitMinor).toBe(200_000);
    expect(r.profitCoverageNote).toMatch(/depreciation/i);
    expect(r.profitCoverageNote).toMatch(/payroll/i);
  });

  it('states its period, timezone, definitions and freshness', async () => {
    const h = await makeHotel();
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-09' });
    expect(r).toMatchObject({ from: '2026-11-02', to: '2026-11-09', timezone: 'Asia/Kolkata', currency: 'INR' });
    expect(r.generatedAt).toBeInstanceOf(Date);
    expect(r.definitions.adr).toBeTruthy();
    expect(r.definitions.bookedRevenue).toBeTruthy();
  });

  it('reports channel mix by booking source', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    await book(h, '2026-11-20', '2026-11-21');
    await book(h, '2026-11-20', '2026-11-21', { source: 'walk_in' });
    await book(h, '2026-11-20', '2026-11-21', { source: 'walk_in' });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.channelMix.find((c) => c.source === 'walk_in')).toMatchObject({ reservations: 2, bookedNetMinor: 600_000 });
    expect(r.channelMix.find((c) => c.source === 'phone')).toMatchObject({ reservations: 1 });
  });

  it('never returns data for another tenant', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    await book(a, '2026-11-20', '2026-11-21');
    await expect(code(salesReport(b.ctx, { propertyId: a.propertyId, from: '2026-11-02', to: '2026-11-03' }))).resolves.toBe('not_found');
    await expect(code(getToday(b.ctx, a.propertyId))).resolves.toBe('not_found');
    await expect(code(getCalendar(b.ctx, { propertyId: a.propertyId, from: '2026-11-02', to: '2026-11-03' }))).resolves.toBe('not_found');
    expect((await listReservations(b.ctx, { propertyId: a.propertyId })).rows).toEqual([]);
  });
});
