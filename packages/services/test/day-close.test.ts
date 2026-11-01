import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { closeSteps, getCloseChecks, getCloseSnapshot, runDayClose } from '../src/day-close';
import { checkIn, checkOut } from '../src/stay';
import { collectPayment, getFolio, openShift, postAddon } from '../src/folio';
import { ledgerBalances } from '../src/ledger';
import { createReservation, getReservation, moveItem } from '../src/reservations';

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

async function inHouse(h: TestHotel, checkInDate = '2026-11-02', checkOutDate = '2026-11-05') {
  const r = await createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'walk_in',
    guest: { fullName: 'Kiran Shah' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: checkInDate, checkOut: checkOutDate, adults: 2, children: 0 }],
    idempotencyKey: key(),
  });
  await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
  return r;
}

describe('T11 day close', () => {
  it('posts the night for in-house guests, advances the date and reconciles to journals', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const result = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(result.status).toBe('closed');
    expect(result.nextBusinessDate).toBe('2026-11-03');
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.charges).toHaveLength(1);
    expect(f.charges[0]).toMatchObject({ serviceDate: '2026-11-02', businessDate: '2026-11-02', grossMinor: nightly });
    const snap = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    expect(snap).toMatchObject({
      availableRoomNights: 2,
      occupiedRoomNights: 1,
      occupancyBp: 5000,
      roomRevenueNetMinor: 300_000,
      taxMinor: 36_000,
      adrMinor: 300_000,
      revparMinor: 150_000,
      collectionsNetMinor: 100_000,
    });
    expect(snap.controlTotals.journalDebitMinor).toBe(snap.controlTotals.journalCreditMinor);
    expect(snap.controlTotals.chargesGrossMinor).toBe(nightly);
  });

  it('rerunning a completed close posts nothing and returns the same result', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const first = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const again = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(again.runId).toBe(first.runId);
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
    expect((await ledgerBalances(h.ctx, h.propertyId))['4000']).toBe(-300_000);
  });

  it('resumes after a crash between posting and finalization without double posting', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const run = await closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await closeSteps.post(h.ctx, run.id);
    // Process dies here. A fresh invocation resumes the same run.
    const result = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(result.runId).toBe(run.id);
    expect(result.status).toBe('closed');
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
  });

  it('two simultaneous closes post once and finish on one run', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const [a, b] = await Promise.all([
      runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} }),
      runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} }),
    ]);
    expect(a.runId).toBe(b.runId);
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
  });

  it('refuses to close any date other than the open one', async () => {
    const h = await makeHotel();
    await expect(code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-05', waivers: {} }))).resolves.toBe('wrong_business_date');
  });

  it('skipped nights from an earlier missed post are still earned, once', async () => {
    const h = await makeHotel({ businessDate: '2026-11-01' });
    const r = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'walk_in',
      guest: { fullName: 'Kiran' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-01', checkOut: '2026-11-04', adults: 2, children: 0 }],
      idempotencyKey: key(),
    });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-01', waivers: {} });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect((await getFolio(h.ctx, r.folioId)).charges.map((c) => c.serviceDate)).toEqual(['2026-11-01', '2026-11-02']);
  });
});

describe('a slower run racing a finished close', () => {
  it('posting from a run that lost the race does not reopen the closed run', async () => {
    const h = await makeHotel();
    await inHouse(h);
    const first = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await closeSteps.post(h.ctx, first.runId);
    const { rows } = await testAdmin().query<{ status: string }>(`SELECT status FROM day_close_runs WHERE id = $1`, [first.runId]);
    expect(rows[0]?.status).toBe('closed');
    await expect(closeSteps.finalize(h.ctx, first.runId)).resolves.toEqual({ finalized: true });
  });

  it('a stale run cannot post into a date that has already closed', async () => {
    const h = await makeHotel();
    const first = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    // A channel booking may carry a night before the open date. It must post to the open date, not the closed one.
    const { ingestChannelEvent, createConnection, addChannelMapping, activateConnection } = await import('../src/distribution');
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    const ingested = await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: randomUUID(), externalReservationId: 'LATE', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-02', checkOut: '2026-11-04', adults: 1, children: 0, guestName: 'Late OTA', nightlyMinor: 100_000 } });
    const d = await getReservation(h.ctx, ingested.reservationId as string);
    await checkIn(h.ctx, { reservationId: d.id, expectedVersion: d.version, canOverride: false });

    await expect(closeSteps.post(h.ctx, first.runId)).resolves.toEqual({ posted: 0 });
    expect((await getFolio(h.ctx, d.folioIds[0] as string)).charges).toHaveLength(0);
  });

  it('beginning a run after the date closed returns the closed run unchanged', async () => {
    const h = await makeHotel();
    const first = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const again = await closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(again).toMatchObject({ id: first.runId, status: 'closed' });
  });

  it('five concurrent closes all succeed on one run with one snapshot', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const results = await Promise.all(Array.from({ length: 5 }, () => runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} })));
    expect(new Set(results.map((x) => x.runId)).size).toBe(1);
    expect(results.every((x) => x.status === 'closed')).toBe(true);
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
    const { rows } = await testAdmin().query<{ status: string; n: number }>(
      `SELECT status, (SELECT count(*)::int FROM day_close_snapshots s WHERE s.run_id = r.id) AS n FROM day_close_runs r WHERE r.id = $1`,
      [results[0]?.runId],
    );
    expect(rows[0]).toEqual({ status: 'closed', n: 1 });
  });
});

describe('close checks', () => {
  it('cannot close a date that has not started, so the open date never runs ahead of the calendar', async () => {
    const h = await makeHotel();
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    // It is still 12:00 IST on the 2nd, and the 3rd is now open.
    const checks = await getCloseChecks(h.ctx, h.propertyId);
    expect(checks.find((c) => c.code === 'date_not_started')).toMatchObject({ severity: 'blocking' });
    await expect(code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-03', waivers: { date_not_started: 'please' } }))).resolves.toBe('close_blocked');
    h.clock.set('2026-11-03T18:00:00Z'); // 23:30 IST on the 3rd.
    expect((await getCloseChecks(h.ctx, h.propertyId)).find((c) => c.code === 'date_not_started')).toBeUndefined();
    await expect(code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-03', waivers: {} }))).resolves.toBe('ok');
  });

  it('a late-night close before the cutover still closes the date that just ended', async () => {
    const h = await makeHotel();
    h.clock.set('2026-11-02T21:00:00Z'); // 02:30 IST on the 3rd, before the 04:00 cutover.
    await expect(code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} }))).resolves.toBe('ok');
    expect((await getCloseChecks(h.ctx, h.propertyId)).find((c) => c.code === 'date_not_started')).toMatchObject({ severity: 'blocking' });
  });

  it('a permitted warning requires a recorded reason', async () => {
    const h = await makeHotel();
    await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'phone',
      guest: { fullName: 'Late Arrival' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    const checks = await getCloseChecks(h.ctx, h.propertyId);
    expect(checks.find((c) => c.code === 'unresolved_arrivals')).toMatchObject({ severity: 'warning', count: 1 });
    await expect(code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} }))).resolves.toBe('waiver_required');
    const result = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: { unresolved_arrivals: 'Guest confirmed arrival at 2am' } });
    expect(result.status).toBe('closed');
    const snap = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    expect(snap.waivers).toEqual({ unresolved_arrivals: 'Guest confirmed arrival at 2am' });
  });

  it('a blocking error stops closure and cannot be waived', async () => {
    const h = await makeHotel();
    // Simulates corruption that no application path can produce: a charge whose schedule line says posted but has no charge.
    await inHouse(h);
    await testAdmin().query(
      `UPDATE charge_schedule_lines SET status = 'posted' WHERE tenant_id = $1 AND service_date = '2026-11-02'`,
      [h.tenantId],
    );
    const checks = await getCloseChecks(h.ctx, h.propertyId);
    expect(checks.find((c) => c.code === 'posted_without_charge')).toMatchObject({ severity: 'blocking', count: 1 });
    await expect(
      code(runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: { posted_without_charge: 'please' } })),
    ).resolves.toBe('close_blocked');
  });

  it('flags open cash shifts', async () => {
    const h = await makeHotel();
    await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 0 });
    const checks = await getCloseChecks(h.ctx, h.propertyId);
    expect(checks.find((c) => c.code === 'open_cash_shifts')).toMatchObject({ severity: 'warning', count: 1 });
  });
});

describe('T23 inputs changing during close', () => {
  it('reconciles a stay checked in after posting, so no eligible charge is omitted', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    await inHouse(h);
    const run = await closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await closeSteps.post(h.ctx, run.id);
    const late = await inHouse(h, '2026-11-02', '2026-11-03');
    const result = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(result.status).toBe('closed');
    expect((await getFolio(h.ctx, late.folioId)).charges).toHaveLength(1);
    const snap = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    expect(snap.occupiedRoomNights).toBe(2);
    expect(snap.roomRevenueNetMinor).toBe(600_000);
  });

  it('finalize refuses a stale watermark and reports it instead of snapshotting', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    await inHouse(h);
    const run = await closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await closeSteps.post(h.ctx, run.id);
    await inHouse(h, '2026-11-02', '2026-11-03');
    await expect(closeSteps.finalize(h.ctx, run.id)).resolves.toEqual({ finalized: false, reason: 'inputs_changed' });
  });

  it('extending a stay during close is reflected before the snapshot', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const r = await inHouse(h, '2026-11-02', '2026-11-03');
    const run = await closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await closeSteps.post(h.ctx, run.id);
    const d = await getReservation(h.ctx, r.reservationId);
    await moveItem(h.ctx, { itemId: d.items[0]!.id, expectedVersion: d.items[0]!.version, checkOut: '2026-11-04' });
    const result = await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect(result.status).toBe('closed');
    const after = await getReservation(h.ctx, r.reservationId);
    expect(after.items[0]!.schedule.map((s) => [s.serviceDate, s.status])).toEqual([
      ['2026-11-02', 'posted'],
      ['2026-11-03', 'scheduled'],
    ]);
  });

  it('payments racing the close land wholly on one side: the snapshot equals its own date', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const r = await inHouse(h);
    const payments = Array.from({ length: 12 }, () =>
      collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 1_000, idempotencyKey: key() }),
    );
    const [closed] = await Promise.all([runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} }), ...payments]);
    expect(closed.status).toBe('closed');
    const f = await getFolio(h.ctx, r.folioId);
    const onDate = f.payments.filter((p) => p.businessDate === '2026-11-02').reduce((s, p) => s + p.amountMinor, 0);
    const snap = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    expect(snap.collectionsNetMinor).toBe(onDate);
    expect(f.payments).toHaveLength(12);
  });
});

describe('after close', () => {
  it('a late correction keeps its service date, posts to the open date and leaves the closed snapshot alone', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    const before = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    await postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Missed minibar', netMinor: 10_000, serviceDate: '2026-11-02' });
    const f = await getFolio(h.ctx, r.folioId);
    const late = f.charges.find((c) => c.kind === 'addon');
    expect(late).toMatchObject({ serviceDate: '2026-11-02', businessDate: '2026-11-03' });
    expect(await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02')).toEqual(before);
  });

  it('checkout before audit then close: the night is not charged twice', async () => {
    const h = await makeHotel();
    const r = await inHouse(h, '2026-11-02', '2026-11-03');
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
    const d = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: d.version, disposition: 'settled', departure: '2026-11-03' });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
    const snap = await getCloseSnapshot(h.ctx, h.propertyId, '2026-11-02');
    expect(snap.roomRevenueNetMinor).toBe(300_000);
    expect(snap.occupiedRoomNights).toBe(1);
  });

  it('new bookings after close belong to the next date', async () => {
    const h = await makeHotel();
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {} });
    await expect(
      code(createReservation(h.ctx, {
        propertyId: h.propertyId,
        source: 'walk_in',
        guest: { fullName: 'Too Late' },
        items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 1, children: 0 }],
        idempotencyKey: key(),
      })),
    ).resolves.toBe('invalid_dates');
  });
});
