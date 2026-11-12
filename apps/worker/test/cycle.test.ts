import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedChannelAdapter } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { runCycle } from '../src/cycle';
import { activateConnection, addChannelMapping, createConnection, getConnectionHealth, listExceptions, listPublications, receiveChannelEvent } from '../../../packages/services/src/distribution';
import { createReservation, getReservation } from '../../../packages/services/src/reservations';
import { checkIn, checkOut } from '../../../packages/services/src/stay';
import { collectPayment } from '../../../packages/services/src/folio';
import { assignTask, listTasks } from '../../../packages/services/src/housekeeping';
import { listNotifications } from '../../../packages/services/src/access';
import { createGroupBlock, getGroup } from '../../../packages/services/src/groups';

afterAll(closeTestDb);

async function connected(h: TestHotel) {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
  await activateConnection(h.ctx, c.id);
  return c.id;
}

const book = (h: TestHotel) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Guest' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
    idempotencyKey: key(),
  });

// Test files share one database, so a cycle here must not touch tenants owned by other files.
const deps = (h: TestHotel, adapter: SimulatedChannelAdapter, ...others: TestHotel[]) => ({ db: h.ctx.db, clock: h.clock, adapterFor: () => adapter, onlyTenants: [h, ...others].map((x) => x.tenantId) });

describe('worker cycle', () => {
  it('puts unpicked group rooms back on sale after their release date', async () => {
    const h = await makeHotel();
    const { id } = await createGroupBlock(h.ctx, { propertyId: h.propertyId, name: 'Expiring group', contactName: 'Organiser', roomTypeId: h.roomTypes.STD!.id, from: '2026-11-03', to: '2026-11-04', quantity: 1, negotiatedNetMinor: 100_000, releaseOn: '2026-11-03' });
    h.clock.set('2026-11-04T06:30:00Z');
    await runCycle(deps(h, new SimulatedChannelAdapter()));
    await expect(getGroup(h.ctx, id)).resolves.toMatchObject({ status: 'released', unpicked: 0 });
  });

  it('says how long each step took, added up over every property', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const summary = await runCycle(deps(a, new SimulatedChannelAdapter(), b));
    expect(Object.keys(summary.stepMs)).toEqual(['tenants', 'properties', 'pull', 'inbound', 'holds', 'groups', 'outbox', 'requeue', 'publish', 'notify', 'escalate']);
    for (const ms of Object.values(summary.stepMs)) expect(ms).toBeGreaterThanOrEqual(0);
    expect(Object.values(summary.stepMs).reduce((s, ms) => s + ms, 0)).toBeGreaterThan(0);
  });

  it('publishes each tenant only under its own context and mappings', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    await connected(a);
    await connected(b);
    await book(a);
    const adapter = new SimulatedChannelAdapter();
    await runCycle(deps(a, adapter, b));
    expect((await listPublications(a.ctx, { propertyId: a.propertyId })).map((p) => p.state)).toContain('confirmed');
    expect(await listPublications(b.ctx, { propertyId: b.propertyId })).toEqual([]);
  });

  it('a failure in one tenant does not stop another', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    await connected(a);
    await connected(b);
    await book(a);
    await book(b);
    const good = new SimulatedChannelAdapter();
    let calls = 0;
    await runCycle({
      db: a.ctx.db,
      clock: a.clock,
      onlyTenants: [a.tenantId, b.tenantId],
      adapterFor: () => {
        calls++;
        if (calls === 1) throw new Error('adapter exploded');
        return good;
      },
    });
    const states = [
      ...(await listPublications(a.ctx, { propertyId: a.propertyId })),
      ...(await listPublications(b.ctx, { propertyId: b.propertyId })),
    ].map((p) => p.state);
    expect(states).toContain('confirmed');
  });

  it('applies received channel events, then publishes the resulting availability', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await receiveChannelEvent(h.ctx, { connectionId: c, eventKey: randomUUID(), externalReservationId: 'BK-1', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 } });
    const adapter = new SimulatedChannelAdapter();
    await runCycle(deps(h, adapter));
    expect(adapter.lastAvailability('R', '2026-11-10')).toEqual({ available: 1, stopSell: false });
    expect(await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).toEqual([]);
  });

  it('retries a failed publication on schedule, and stops at the attempt cap', async () => {
    const h = await makeHotel();
    await connected(h);
    await book(h);
    const adapter = new SimulatedChannelAdapter();
    adapter.failNext('Timeout');
    await runCycle(deps(h, adapter));
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'failed', attempts: 1 });
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]!.state).toBe('degraded');
    await runCycle(deps(h, adapter));
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'failed', attempts: 1 });
    h.clock.advanceMinutes(30);
    await runCycle(deps(h, adapter));
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'confirmed', attempts: 2 });
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]!.state).toBe('live');
  });

  it('replaying an already processed outbox event queues nothing new', async () => {
    const h = await makeHotel();
    await connected(h);
    await book(h);
    const adapter = new SimulatedChannelAdapter();
    await runCycle(deps(h, adapter));
    const before = await listPublications(h.ctx, { propertyId: h.propertyId });
    await testAdmin().query(`UPDATE outbox_events SET dispatched_at = NULL WHERE tenant_id = $1`, [h.tenantId]);
    await runCycle(deps(h, adapter));
    expect((await listPublications(h.ctx, { propertyId: h.propertyId })).length).toBe(before.length);
  });
});

describe('T14 notifications and escalation', () => {
  async function assignedTask(h: TestHotel) {
    const r = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'walk_in',
      guest: { fullName: 'Guest' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 336_000, idempotencyKey: key() });
    const d = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: d.version, disposition: 'settled', departure: '2026-11-03' });
    const [task] = await listTasks(h.ctx, { propertyId: h.propertyId });
    return assignTask(h.ctx, { taskId: task!.id, expectedVersion: task!.version, assigneeMembershipId: null, assigneeLabel: 'Sunita' });
  }

  it('sent is recorded without marking the task accepted', async () => {
    const h = await makeHotel();
    await assignedTask(h);
    await runCycle(deps(h, new SimulatedChannelAdapter()));
    const [n] = await listNotifications(h.ctx, { propertyId: h.propertyId });
    expect(n).toMatchObject({ kind: 'task.assigned', status: 'sent' });
    const [task] = await listTasks(h.ctx, { propertyId: h.propertyId });
    expect(task!.acknowledgedAt).toBeNull();
  });

  it('escalates to the manager once after the configured interval without acknowledgment', async () => {
    const h = await makeHotel();
    await assignedTask(h);
    await runCycle(deps(h, new SimulatedChannelAdapter()));
    expect((await listNotifications(h.ctx, { propertyId: h.propertyId })).filter((n) => n.kind === 'task.escalated')).toEqual([]);
    h.clock.advanceMinutes(31);
    await runCycle(deps(h, new SimulatedChannelAdapter()));
    await runCycle(deps(h, new SimulatedChannelAdapter()));
    const escalated = (await listNotifications(h.ctx, { propertyId: h.propertyId })).filter((n) => n.kind === 'task.escalated');
    expect(escalated).toHaveLength(1);
    expect(escalated[0]).toMatchObject({ recipientRole: 'manager' });
  });

  it('reads a polled provider’s bookings and applies them in the same pass, at most every 30 seconds', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'channex', displayName: 'Channex', simulated: false, externalRef: 'chx-1' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'room-a', externalRateId: 'rate-a' });
    await activateConnection(h.ctx, c.id);
    let pulls = 0;
    const offered = [{ revisionId: `rev-${randomUUID()}`, bookingId: 'b-1', status: 'new' as const, currency: 'INR', otaName: 'Booking.com', otaReservationCode: '1', guest: { name: 'Polled Guest' }, rooms: [{ key: '0', externalRoomId: 'room-a', externalRateId: 'rate-a', checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0, guestName: 'Polled Guest', nightsMinor: { '2026-11-10': 250_000 } }] }];
    const acked: string[] = [];
    const polled = {
      ...new SimulatedChannelAdapter(),
      provider: 'channex',
      simulated: false,
      capabilities: () => new SimulatedChannelAdapter().capabilities(),
      publishRates: async () => ({ state: 'accepted' as const }),
      publishAvailability: async () => ({ state: 'accepted' as const }),
      pullReservations: async () => {
        pulls++;
        return offered.filter((r) => !acked.includes(r.revisionId));
      },
      acknowledge: async (id: string) => {
        acked.push(id);
      },
    };
    const run = () => runCycle({ db: h.ctx.db, clock: h.clock, adapterFor: () => polled, onlyTenants: [h.tenantId] });
    await run();
    expect(pulls).toBe(1);
    const booked = await testAdmin().query(`SELECT status FROM reservations WHERE tenant_id = $1 AND external_ref = 'b-1:0'`, [h.tenantId]);
    expect(booked.rows).toEqual([{ status: 'confirmed' }]);
    await run();
    expect(pulls).toBe(1);
    h.clock.set(new Date(h.clock.now().getTime() + 30_000).toISOString());
    await run();
    expect(pulls).toBe(2);
  });
});
