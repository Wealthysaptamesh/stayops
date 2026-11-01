import { afterAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@stayops/db';
import { eq } from 'drizzle-orm';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { closeSteps, getCloseSnapshot, runDayClose } from '../src/day-close';
import { activateConnection, addChannelMapping, createConnection, ingestChannelEvent } from '../src/distribution';
import { collectPayment, getFolio } from '../src/folio';
import { listTasks } from '../src/housekeeping';
import { reconcileInventory } from '../src/inventory/availability';
import { createMaintenanceBlock } from '../src/inventory/maintenance';
import { confirmHeldReservation, createReservation, getReservation, moveItem } from '../src/reservations';
import { checkIn, ensureEarnedChargesPosted } from '../src/stay';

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

const settled = (p: Promise<unknown>) => Promise.race([p.then(() => 'done', () => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);

const OPEN = '2026-11-02';

const book = (h: TestHotel, checkInDate: string, checkOutDate: string, extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Guest' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: checkInDate, checkOut: checkOutDate, adults: 1, children: 0, ...extra }],
    idempotencyKey: key(),
  });

async function inHouse(h: TestHotel, checkInDate = OPEN, checkOutDate = '2026-11-04') {
  const r = await book(h, checkInDate, checkOutDate);
  await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
  return getReservation(h.ctx, r.reservationId);
}

const begin = (h: TestHotel, date = OPEN) => closeSteps.begin(h.ctx, { propertyId: h.propertyId, businessDate: date, waivers: { unresolved_arrivals: 'Test', open_cash_shifts: 'Test' } });

const fenceHolder = async (h: TestHotel, mode: 'SHARE' | 'UPDATE') => {
  const client = await testAdmin().connect();
  await client.query('BEGIN');
  await client.query(`SELECT 1 FROM property_close_state WHERE property_id = $1 FOR ${mode}`, [h.propertyId]);
  return async () => {
    await client.query('COMMIT');
    client.release();
  };
};

describe('close never finalizes with revenue missing', () => {
  it('reading the watermark waits for work still in flight', async () => {
    const h = await makeHotel();
    const release = await fenceHolder(h, 'SHARE');
    const pending = begin(h);
    await expect(settled(pending)).resolves.toBe('waiting');
    await release();
    await pending;
  });

  it('a pass whose inputs moved on cannot finalize, even if another pass refreshed the mark', async () => {
    const h = await makeHotel();
    const first = await begin(h);
    await closeSteps.post(h.ctx, first.id);
    // A payment changes the inputs without leaving a night unposted, so only the mark can catch it.
    const booked = await book(h, '2026-11-10', '2026-11-11');
    await collectPayment(h.ctx, { folioId: booked.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const second = await begin(h);
    expect(second.inputWatermark).not.toBe(first.inputWatermark);
    await expect(closeSteps.finalize(h.ctx, first.id, first.inputWatermark ?? 0)).resolves.toEqual({ finalized: false, reason: 'inputs_changed' });
  });

  it('finalize refuses while a stay in house still has an earned night unposted', async () => {
    const h = await makeHotel();
    const r = await book(h, OPEN, '2026-11-04');
    const run = await begin(h);
    await closeSteps.post(h.ctx, run.id);
    // A check-in whose change record the watermark never saw.
    await testAdmin().query(`UPDATE reservation_items SET status = 'checked_in' WHERE id = $1`, [r.itemIds[0]]);
    await testAdmin().query(`UPDATE reservations SET status = 'checked_in' WHERE id = $1`, [r.reservationId]);
    await expect(closeSteps.finalize(h.ctx, run.id)).resolves.toEqual({ finalized: false, reason: 'inputs_changed' });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: OPEN, waivers: {} });
    expect((await getFolio(h.ctx, r.folioId)).charges).toHaveLength(1);
  });

  it('a late-arriving night is shown in the snapshot that posted it', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: key(), externalReservationId: 'LATE-1', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-01', checkOut: '2026-11-03', adults: 1, children: 0, guestName: 'Late', nightlyMinor: 300_000 } });
    const [row] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.externalRef, 'LATE-1')));
    await checkIn(h.ctx, { reservationId: row!.id, expectedVersion: row!.version, canOverride: false });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: OPEN, waivers: {} });
    const snapshot = await getCloseSnapshot(h.ctx, h.propertyId, OPEN);
    expect(snapshot.roomRevenueNetMinor).toBe(300_000);
    expect(snapshot.priorDateRoomRevenueNetMinor).toBe(300_000);
    expect(snapshot.roomRevenueNetMinor + snapshot.priorDateRoomRevenueNetMinor).toBe(snapshot.controlTotals.chargesNetMinor);
  });

  it('the desk cannot backdate a stay by calling it an OTA booking', async () => {
    const h = await makeHotel();
    const result = createReservation(h.ctx, { propertyId: h.propertyId, source: 'ota', guest: { fullName: 'Backdated' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-01', checkOut: '2026-11-03', adults: 1, children: 0 }], idempotencyKey: key() });
    await expect(code(result)).resolves.toBe('invalid_dates');
  });
});

describe('close cannot post into a stay checkout just finished', () => {
  it('a night cancelled by checkout while close waited on the bill stays cancelled', async () => {
    const h = await makeHotel();
    const r = await inHouse(h);
    const itemId = r.items[0]!.id;
    const folioId = r.folioIds[0]!;
    const checkout = await testAdmin().connect();
    await checkout.query('BEGIN');
    await checkout.query('SELECT 1 FROM folios WHERE id = $1 FOR UPDATE', [folioId]);
    const pending = withTenant(h.ctx.db, h.tenantId, (tx) => ensureEarnedChargesPosted(tx, h.ctx, itemId, '2026-11-03', OPEN));
    await expect(settled(pending)).resolves.toBe('waiting');
    await checkout.query(`UPDATE charge_schedule_lines SET status = 'cancelled' WHERE item_id = $1`, [itemId]);
    await checkout.query(`UPDATE reservation_items SET status = 'checked_out' WHERE id = $1`, [itemId]);
    await checkout.query(`UPDATE folios SET status = 'closed' WHERE id = $1`, [folioId]);
    await checkout.query('COMMIT');
    checkout.release();
    await expect(pending).resolves.toMatchObject({ posted: 0 });
    expect((await getFolio(h.ctx, folioId)).charges).toHaveLength(0);
    const detail = await getReservation(h.ctx, r.id);
    expect(detail.items[0]!.schedule.every((l) => l.status === 'cancelled')).toBe(true);
  });
});

describe('a guest in house or promised a room is never moved automatically', () => {
  it('extending into a night taken on their room fails, rather than moving them', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const guest = await inHouse(h);
    const room = guest.items[0]!.rooms[0]!;
    await book(h, '2026-11-04', '2026-11-05', { roomId: room.id });
    await expect(code(moveItem(h.ctx, { itemId: guest.items[0]!.id, expectedVersion: guest.items[0]!.version, checkOut: '2026-11-05' }))).resolves.toBe('inventory_conflict');
    const after = await getReservation(h.ctx, guest.id);
    expect(after.items[0]!.rooms.map((x) => x.id)).toEqual([room.id]);
    expect(after.items[0]!.checkOut).toBe('2026-11-04');
  });

  it('a stay promised a room keeps it or fails when its dates change', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const roomId = h.roomTypes.STD!.roomIds[0]!;
    const promised = await book(h, '2026-11-10', '2026-11-12', { roomId });
    await book(h, '2026-11-12', '2026-11-13', { roomId });
    const detail = await getReservation(h.ctx, promised.reservationId);
    await expect(code(moveItem(h.ctx, { itemId: detail.items[0]!.id, expectedVersion: detail.items[0]!.version, checkOut: '2026-11-13' }))).resolves.toBe('inventory_conflict');
  });

  it('extending on the departure day keeps the guest in the room they are in', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const guest = await inHouse(h, OPEN, '2026-11-03');
    // The other room would be the tidier fit, with bookings either side of the new nights.
    const other = h.roomTypes.STD!.roomIds.find((id) => id !== guest.items[0]!.rooms[0]!.id)!;
    await book(h, OPEN, '2026-11-03', { roomId: other });
    await book(h, '2026-11-05', '2026-11-06', { roomId: other });
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: OPEN, waivers: { unresolved_arrivals: 'Test' } });
    const detail = await getReservation(h.ctx, guest.id);
    const moved = await moveItem(h.ctx, { itemId: detail.items[0]!.id, expectedVersion: detail.items[0]!.version, checkOut: '2026-11-05' });
    expect(moved.items[0]!.rooms.map((x) => x.id)).toEqual(detail.items[0]!.rooms.map((x) => x.id));
  });

  it('shortening a stay in house to leave today is allowed and frees later nights', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const guest = await inHouse(h, OPEN, '2026-11-05');
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: OPEN, waivers: {} });
    const detail = await getReservation(h.ctx, guest.id);
    const moved = await moveItem(h.ctx, { itemId: detail.items[0]!.id, expectedVersion: detail.items[0]!.version, checkOut: '2026-11-03' });
    expect(moved.items[0]!.checkOut).toBe('2026-11-03');
    expect(moved.items[0]!.rooms).toHaveLength(1);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('moving a guest out of a room marks it for cleaning', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const guest = await inHouse(h);
    const from = guest.items[0]!.rooms[0]!;
    const to = h.roomTypes.STD!.roomIds.find((id) => id !== from.id)!;
    await moveItem(h.ctx, { itemId: guest.items[0]!.id, expectedVersion: guest.items[0]!.version, roomId: to });
    const tasks = await listTasks(h.ctx, { propertyId: h.propertyId });
    expect(tasks.map((t) => t.roomId)).toContain(from.id);
    const { rows } = await testAdmin().query<{ condition: string }>(`SELECT condition FROM rooms WHERE id = $1`, [from.id]);
    expect(rows[0]!.condition).toBe('dirty');
  });

  it('a stay being checked in right now is not moved out of the way', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const [roomA, roomB] = h.roomTypes.STD!.roomIds as [string, string];
    const flexible = await book(h, OPEN, '2026-11-03', { roomId: roomA, fixedAssignment: false });
    const other = await book(h, OPEN, '2026-11-03', { roomId: roomB, fixedAssignment: false });
    const otherDetail = await getReservation(h.ctx, other.reservationId);
    const inFlight = await testAdmin().connect();
    await inFlight.query('BEGIN');
    await inFlight.query('SELECT 1 FROM reservation_items WHERE id = $1 FOR UPDATE', [flexible.itemIds[0]]);
    const attempt = moveItem(h.ctx, { itemId: otherDetail.items[0]!.id, expectedVersion: otherDetail.items[0]!.version, roomId: roomA });
    const outcome = await Promise.race([code(attempt), new Promise((resolve) => setTimeout(() => resolve('blocked'), 400))]);
    await inFlight.query('COMMIT');
    inFlight.release();
    await attempt.catch(() => undefined);
    expect(outcome).toBe('inventory_conflict');
  });
});

describe('every inventory change takes the close fence', () => {
  it('confirming a held stay and blocking a room both wait for a finalizing close', async () => {
    const h = await makeHotel();
    const held = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', status: 'held', guest: { fullName: 'Held' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }], idempotencyKey: key() });
    const release = await fenceHolder(h, 'UPDATE');
    const confirming = confirmHeldReservation(h.ctx, { reservationId: held.reservationId, expectedVersion: held.version });
    const blocking = createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: h.roomTypes.STD!.roomIds[1]!, from: '2026-11-20', to: '2026-11-21', reason: 'Paint' });
    await expect(settled(Promise.all([confirming, blocking]))).resolves.toBe('waiting');
    await expect(settled(confirming)).resolves.toBe('waiting');
    await expect(settled(blocking)).resolves.toBe('waiting');
    await release();
    await Promise.all([confirming, blocking]);
  });
});
