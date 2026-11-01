import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { checkIn, checkOut, checkoutPreview, ensureEarnedChargesPosted } from '../src/stay';
import { collectPayment, getFolio, postAddon } from '../src/folio';
import { ledgerBalances } from '../src/ledger';
import { acknowledgeTask, assignTask, listTasks, transitionTask } from '../src/housekeeping';
import { createReservation, getReservation } from '../src/reservations';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { markRoomCondition } from '../src/housekeeping';
import { withTenant } from '@stayops/db';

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

const stay = (h: TestHotel, checkInDate = '2026-11-02', checkOutDate = '2026-11-04', extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'walk_in',
    guest: { fullName: 'Rahul Menon' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: checkInDate, checkOut: checkOutDate, adults: 2, children: 0 }],
    idempotencyKey: key(),
    ...extra,
  });

const nightly = 336_000; // ₹3,000 + synthetic 12% tax

describe('check-in', () => {
  it('checks in to a ready room and pins the assignment', async () => {
    const h = await makeHotel();
    const r = await stay(h);
    const res = await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    expect(res.status).toBe('checked_in');
    expect(res.items[0]).toMatchObject({ status: 'checked_in', assignmentFixed: true });
  });

  it('requires a ready room or a manager override with a reason', async () => {
    const h = await makeHotel();
    const r = await stay(h);
    const roomId = (await getReservation(h.ctx, r.reservationId)).items[0]!.rooms[0]!.id;
    await markRoomCondition(h.ctx, { roomId, condition: 'dirty' });
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false }))).resolves.toBe('room_not_ready');
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false, overrideReason: 'Guest waiting' }))).resolves.toBe('forbidden');
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: true }))).resolves.toBe('room_not_ready');
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: true, overrideReason: 'Guest waiting, supervisor checked' }))).resolves.toBe('ok');
  });

  it('refuses a stale version', async () => {
    const h = await makeHotel();
    const r = await stay(h);
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version + 1, canOverride: false }))).resolves.toBe('version_conflict');
  });

  it('refuses an arrival before its date', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-10', '2026-11-11');
    await expect(code(checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false }))).resolves.toBe('too_early');
  });
});

describe('T22 checkout and earned charges', () => {
  it('checkout before audit posts earned nights; re-running the shared operation posts nothing more', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
    h.clock.set('2026-11-03T02:00:00Z'); // 07:30 IST next day. Audit has not run.
    const current = await getReservation(h.ctx, r.reservationId);
    const out = await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled' });
    expect(out.status).toBe('checked_out');
    const folio = await getFolio(h.ctx, r.folioId);
    expect(folio.charges).toHaveLength(1);
    expect(folio).toMatchObject({ chargesMinor: nightly, balanceMinor: 0, status: 'closed' });
    const item = current.items[0]!;
    const posted = await withTenant(h.ctx.db, h.tenantId, (tx) => ensureEarnedChargesPosted(tx, h.ctx, item.id, '2026-11-03', '2026-11-02'));
    expect(posted.posted).toBe(0);
    expect((await ledgerBalances(h.ctx, h.propertyId))['4000']).toBe(-300_000);
  });

  it('early departure cancels unearned nights, charges an explicit policy fee and releases future claims', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const r = await stay(h, '2026-11-02', '2026-11-05');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-03T04:00:00Z');
    const current = await getReservation(h.ctx, r.reservationId);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly + 56_000, idempotencyKey: key() });
    await checkOut(h.ctx, {
      reservationId: r.reservationId,
      expectedVersion: current.version,
      disposition: 'settled',
      earlyDepartureCharge: { netMinor: 50_000, reason: 'Early departure fee per policy' },
    });
    const after = await getReservation(h.ctx, r.reservationId);
    const statuses = Object.fromEntries(after.items[0]!.schedule.map((s) => [s.serviceDate, s.status]));
    expect(statuses).toEqual({ '2026-11-02': 'posted', '2026-11-03': 'cancelled', '2026-11-04': 'cancelled' });
    const folio = await getFolio(h.ctx, r.folioId);
    expect(folio.charges.map((c) => c.kind).sort()).toEqual(['policy', 'room']);
    expect(folio.balanceMinor).toBe(0);
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['4020']).toBe(-50_000);
    expect(ledger['4000']).toBe(-300_000);
    const avail = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-03', '2026-11-05');
    expect(avail.map((d) => d.available)).toEqual([1, 1]);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('earns every night up to the real departure date even when no audit has run', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const r = await stay(h, '2026-11-02', '2026-11-06');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-04T04:00:00Z'); // 09:30 IST on the 4th. Two nights slept, business date still the 2nd.
    expect(await checkoutPreview(h.ctx, r.reservationId)).toMatchObject({ departure: '2026-11-04', unpostedMinor: nightly * 2 });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly * 2, idempotencyKey: key() });
    const current = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled' });
    expect((await getFolio(h.ctx, r.folioId)).charges.map((c) => c.serviceDate)).toEqual(['2026-11-02', '2026-11-03']);
  });

  it('before the cutover a departure belongs to the previous day', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const r = await stay(h, '2026-11-02', '2026-11-06');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-03T21:00:00Z'); // 02:30 IST on the 4th, before the 04:00 cutover.
    expect(await checkoutPreview(h.ctx, r.reservationId)).toMatchObject({ departure: '2026-11-03' });
  });

  it('refuses checkout with a guest balance due and explains the amount', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-03T02:00:00Z');
    const current = await getReservation(h.ctx, r.reservationId);
    const preview = await checkoutPreview(h.ctx, r.reservationId);
    expect(preview).toMatchObject({ balanceDueMinor: nightly, unpostedMinor: nightly, departure: '2026-11-03' });
    await expect(code(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled' }))).resolves.toBe('balance_due');
    const after = await getFolio(h.ctx, r.folioId);
    expect(after.charges).toHaveLength(0);
  });

  it('moves a company balance to receivable with an explicit disposition', async () => {
    const h = await makeHotel();
    const company = await import('../src/companies').then((m) => m.createCompany(h.ctx, { name: 'Acme Travel', kind: 'company' }));
    const r = await stay(h, '2026-11-02', '2026-11-03', { payerType: 'company', companyId: company.id });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-03T02:00:00Z');
    const current = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'transfer_to_ar' });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1110']).toBe(nightly);
    expect(ledger['1100'] ?? 0).toBe(0);
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.status).toBe('closed');
    expect(f.invoices).toHaveLength(1);
  });

  it('refuses a transfer to receivable for a plain guest folio', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    h.clock.set('2026-11-03T02:00:00Z');
    const current = await getReservation(h.ctx, r.reservationId);
    await expect(code(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'transfer_to_ar' }))).resolves.toBe('invalid_disposition');
  });

  it('issues sequential invoices tied to the folio snapshot', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const out = async () => {
      const r = await stay(h, '2026-11-02', '2026-11-03');
      await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
      await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
      const current = await getReservation(h.ctx, r.reservationId);
      await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled', departure: '2026-11-03' });
      return getFolio(h.ctx, r.folioId);
    };
    const a = await out();
    const b = await out();
    expect(a.invoices[0]!.number).toBe('INV-000001');
    expect(b.invoices[0]!.number).toBe('INV-000002');
    expect(a.invoices[0]!.totalMinor).toBe(nightly);
    expect(a.invoices[0]!.snapshot).toMatchObject({ taxMinor: 36_000, netMinor: 300_000 });
  });

  it('rejects a charge after the folio has closed instead of changing a final bill', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
    const current = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled', departure: '2026-11-03' });
    await expect(code(postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Late minibar', netMinor: 100, serviceDate: '2026-11-02' }))).resolves.toBe('folio_closed');
  });

  it('a concurrent payment cannot leave a stale final balance', async () => {
    const h = await makeHotel();
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const current = await getReservation(h.ctx, r.reservationId);
    const results = await Promise.all([
      code(collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() })),
      code(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled', departure: '2026-11-03' })),
    ]);
    const f = await getFolio(h.ctx, r.folioId);
    if (results[1] === 'ok') {
      expect(f).toMatchObject({ status: 'closed', balanceMinor: 0 });
      expect(results[0]).toBe('ok');
    } else {
      expect(results[1]).toBe('balance_due');
      expect(f.status).toBe('open');
    }
  });
});

describe('T14 housekeeping', () => {
  const finishedStay = async (h: TestHotel) => {
    const r = await stay(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: nightly, idempotencyKey: key() });
    const current = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: current.version, disposition: 'settled', departure: '2026-11-03' });
    return { r, roomId: current.items[0]!.rooms[0]!.id };
  };

  it('checkout creates one cleaning task and marks the room dirty', async () => {
    const h = await makeHotel();
    const { roomId } = await finishedStay(h);
    const tasks = await listTasks(h.ctx, { propertyId: h.propertyId });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ roomId, kind: 'turnaround', status: 'dirty', roomCondition: 'dirty' });
  });

  it('walks to ready through the inspected workflow, with version checks', async () => {
    const h = await makeHotel();
    await finishedStay(h);
    const [task] = await listTasks(h.ctx, { propertyId: h.propertyId });
    let v = task!.version;
    const assigned = await assignTask(h.ctx, { taskId: task!.id, expectedVersion: v, assigneeMembershipId: null, assigneeLabel: 'Sunita' });
    v = assigned.version;
    await expect(code(transitionTask(h.ctx, { taskId: task!.id, expectedVersion: v, status: 'inspected', canInspect: true }))).resolves.toBe('invalid_transition');
    await expect(code(transitionTask(h.ctx, { taskId: task!.id, expectedVersion: v + 9, status: 'cleaning', canInspect: true }))).resolves.toBe('version_conflict');
    const cleaning = await transitionTask(h.ctx, { taskId: task!.id, expectedVersion: v, status: 'cleaning', canInspect: true });
    expect(cleaning.roomCondition).toBe('cleaning');
    const clean = await transitionTask(h.ctx, { taskId: task!.id, expectedVersion: cleaning.version, status: 'clean', canInspect: true });
    expect(clean.roomCondition).toBe('clean');
    const ready = await transitionTask(h.ctx, { taskId: task!.id, expectedVersion: clean.version, status: 'inspected', canInspect: true });
    expect(ready.roomCondition).toBe('ready');
  });

  it('only an authorized role may mark a room inspected', async () => {
    const h = await makeHotel();
    await finishedStay(h);
    const [task] = await listTasks(h.ctx, { propertyId: h.propertyId });
    const c = await transitionTask(h.ctx, { taskId: task!.id, expectedVersion: task!.version, status: 'cleaning', canInspect: false });
    const d = await transitionTask(h.ctx, { taskId: task!.id, expectedVersion: c.version, status: 'clean', canInspect: false });
    await expect(code(transitionTask(h.ctx, { taskId: task!.id, expectedVersion: d.version, status: 'inspected', canInspect: false }))).resolves.toBe('forbidden');
  });

  it('keeps sent and accepted separate', async () => {
    const h = await makeHotel();
    await finishedStay(h);
    const [task] = await listTasks(h.ctx, { propertyId: h.propertyId });
    const assigned = await assignTask(h.ctx, { taskId: task!.id, expectedVersion: task!.version, assigneeMembershipId: null, assigneeLabel: 'Sunita' });
    expect(assigned.acknowledgedAt).toBeNull();
    const acked = await acknowledgeTask(h.ctx, { taskId: task!.id });
    expect(acked.acknowledgedAt).not.toBeNull();
  });

  it('a dirty vacant room stays commercially available for later dates', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    await finishedStay(h);
    const later = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-20', '2026-11-21');
    expect(later[0]!.available).toBe(1);
  });
});
