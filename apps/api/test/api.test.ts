import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { createApp } from '../src/app';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { addSiteDomain, createSite, publishSite } from '../../../packages/services/src/website/sites';
import { createConnection, addChannelMapping, activateConnection } from '../../../packages/services/src/distribution';
import type { Role } from '../../../packages/domain/src/index';

let app: INestApplication;
let server: Parameters<typeof request>[0];

interface Persona {
  subject: string;
  userId: string;
  membershipId: string;
  agent: ReturnType<typeof request.agent>;
}

async function addUser(h: TestHotel, role: Role, properties: string[] = [h.propertyId]): Promise<Persona> {
  const admin = testAdmin();
  const subject = `test:${role}:${randomUUID()}`;
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, `${role}@example.test`, role]);
  const userId = users[0]!.id;
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, userId]);
  const membershipId = members[0]!.id;
  for (const p of properties) await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [h.tenantId, membershipId, p, role]);
  const agent = request.agent(server);
  await agent.post('/v1/auth/dev-sign-in').send({ subject }).expect(201);
  return { subject, userId, membershipId, agent };
}

const reservationBody = (h: TestHotel, checkIn = '2026-11-02', checkOut = '2026-11-03') => ({
  source: 'walk_in',
  guest: { fullName: 'Rahul Menon', phone: '+91 98000 00000' },
  items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn, checkOut, adults: 2, children: 0 }],
  idempotencyKey: randomUUID(),
});

beforeAll(async () => {
  const { db } = await testDb();
  const clock = (await makeHotel()).clock;
  app = await createApp({ db, clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 });
  await app.init();
  server = app.getHttpServer();
});

afterAll(async () => {
  await app.close();
  await closeTestDb();
});

describe('sessions', () => {
  it('rejects requests with no session', async () => {
    const h = await makeHotel();
    await request(server).get(`/v1/properties/${h.propertyId}/today`).expect(401);
  });

  it('rejects a forged cookie', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await request(server).get(`/v1/properties/${h.propertyId}/today`).set('Cookie', 'stayops_session=forged-token').expect(401);
    expect(m.membershipId).toBeTruthy();
  });

  it('rejects a session in the old signed format, even when signed with the real secret', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    const body = Buffer.from(JSON.stringify({ userId: m.userId, tenantId: h.tenantId, membershipId: m.membershipId, exp: Date.now() + 60_000 })).toString('base64url');
    const signed = createHmac('sha256', 'test-session-secret').update(body).digest('base64url');
    await request(server).get(`/v1/properties/${h.propertyId}/today`).set('Cookie', `stayops_session=${body}.${signed}`).expect(401);
  });

  it('rejects an expired session', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await m.agent.get(`/v1/properties/${h.propertyId}/today`).expect(200);
    await testAdmin().query(`UPDATE auth_sessions SET expires_at = '2000-01-01' WHERE membership_id = $1`, [m.membershipId]);
    await m.agent.get(`/v1/properties/${h.propertyId}/today`).expect(401);
  });

  it('rejects a session left idle too long', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await testAdmin().query(`UPDATE auth_sessions SET idle_expires_at = '2000-01-01' WHERE membership_id = $1`, [m.membershipId]);
    await m.agent.get(`/v1/properties/${h.propertyId}/today`).expect(401);
  });

  it('sign-out ends the session on the server, not only in the browser', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await m.agent.post('/v1/auth/sign-out').expect(200);
    const { rows } = await testAdmin().query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM auth_sessions WHERE membership_id = $1`, [m.membershipId]);
    expect(rows.every((r) => r.revoked_at !== null)).toBe(true);
  });

  it('a disabled membership loses access immediately, even with a valid cookie', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await m.agent.get(`/v1/properties/${h.propertyId}/today`).expect(200);
    await testAdmin().query(`UPDATE memberships SET status = 'disabled' WHERE id = $1`, [m.membershipId]);
    await m.agent.get(`/v1/properties/${h.propertyId}/today`).expect(401);
  });

  it('refuses an unknown sign-in subject', async () => {
    await request(server).post('/v1/auth/dev-sign-in').send({ subject: 'nobody' }).expect(401);
  });

  it('refuses to start with an identity provider it does not implement', async () => {
    const { db } = await testDb();
    const clock = (await makeHotel()).clock;
    await expect(createApp({ db, clock, sessionSecret: 'x', identityProvider: 'clerk', simulatorPaymentSecret: 'x', allowedOrigins: [] })).rejects.toThrow(/identity provider/i);
  });

  it('refuses to start in production with simulated identity', async () => {
    const { db } = await testDb();
    const clock = (await makeHotel()).clock;
    await expect(createApp({ db, clock, sessionSecret: 'x', identityProvider: 'simulated', simulatorPaymentSecret: 'x', allowedOrigins: [], production: true })).rejects.toThrow(/production/i);
  });

  it('rejects a state change from an unknown browser origin', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).set('Origin', 'https://evil.example').send(reservationBody(h)).expect(403);
    await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).set('Origin', 'http://localhost:3000').send(reservationBody(h)).expect(201);
  });

  it('session endpoint lists only granted properties', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'reception');
    const res = await m.agent.get('/v1/auth/session').expect(200);
    expect(res.body.properties).toHaveLength(1);
    expect(res.body.properties[0]).toMatchObject({ propertyId: h.propertyId, role: 'reception', businessDate: '2026-11-02' });
    expect(res.body.properties[0].permissions).toContain('reservation.create');
    expect(res.body.properties[0].permissions).not.toContain('pricing.commit');
  });
});

describe('T13 tenant isolation over HTTP', () => {
  it('cannot read another tenant property, report or calendar', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const manager = await addUser(a, 'manager');
    await manager.agent.get(`/v1/properties/${b.propertyId}/today`).expect(403);
    await manager.agent.get(`/v1/properties/${b.propertyId}/calendar?from=2026-11-02&to=2026-11-03`).expect(403);
    await manager.agent.get(`/v1/properties/${b.propertyId}/reports/sales?from=2026-11-02&to=2026-11-03`).expect(403);
  });

  it('cannot read or change another tenant reservation through its own property path', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const managerB = await addUser(b, 'manager');
    const created = await managerB.agent.post(`/v1/properties/${b.propertyId}/reservations`).send(reservationBody(b)).expect(201);
    const managerA = await addUser(a, 'manager');
    await managerA.agent.get(`/v1/properties/${a.propertyId}/reservations/${created.body.reservationId}`).expect(404);
    await managerA.agent.post(`/v1/properties/${a.propertyId}/reservations/${created.body.reservationId}/cancel`).send({ expectedVersion: 1, reason: 'attack' }).expect(404);
    await managerA.agent.get(`/v1/properties/${a.propertyId}/folios/${created.body.folioId}`).expect(404);
    const still = await managerB.agent.get(`/v1/properties/${b.propertyId}/reservations/${created.body.reservationId}`).expect(200);
    expect(still.body.status).toBe('confirmed');
  });

  it('a grant on one property does not reach a sibling property in the same tenant', async () => {
    const h = await makeHotel();
    const { createProperty } = await import('../../../packages/services/src/property');
    const sibling = await createProperty(h.ctx, { name: 'Sibling', legalName: 'Sibling', businessDate: '2026-11-02' });
    const m = await addUser(h, 'manager');
    await m.agent.get(`/v1/properties/${sibling}/today`).expect(403);
    const created = await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).send(reservationBody(h)).expect(201);
    const owner = await addUser(h, 'owner', [sibling]);
    await owner.agent.get(`/v1/properties/${sibling}/reservations/${created.body.reservationId}`).expect(404);
  });

  it('search results never include another tenant', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const managerB = await addUser(b, 'manager');
    await managerB.agent.post(`/v1/properties/${b.propertyId}/reservations`).send({ ...reservationBody(b), guest: { fullName: 'Secret Guest' } }).expect(201);
    const managerA = await addUser(a, 'manager');
    const res = await managerA.agent.get(`/v1/properties/${a.propertyId}/reservations?search=Secret`).expect(200);
    expect(res.body.rows).toEqual([]);
  });
});

describe('role boundaries', () => {
  it('housekeeper cannot see money or reservations, and can work tasks', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    const created = await manager.agent.post(`/v1/properties/${h.propertyId}/reservations`).send(reservationBody(h)).expect(201);
    const hk = await addUser(h, 'housekeeper');
    await hk.agent.get(`/v1/properties/${h.propertyId}/folios/${created.body.folioId}`).expect(403);
    await hk.agent.get(`/v1/properties/${h.propertyId}/reservations`).expect(403);
    await hk.agent.get(`/v1/properties/${h.propertyId}/today`).expect(403);
    await hk.agent.get(`/v1/properties/${h.propertyId}/reports/sales?from=2026-11-02&to=2026-11-03`).expect(403);
    await hk.agent.get(`/v1/properties/${h.propertyId}/tasks`).expect(200);
  });

  it('reception cannot commit prices or close the day', async () => {
    const h = await makeHotel();
    const r = await addUser(h, 'reception');
    await r.agent.post(`/v1/properties/${h.propertyId}/pricing/preview`).send({ scope: { from: '2026-11-10', to: '2026-11-11' }, operation: { type: 'add', valueMinor: 100 } }).expect(403);
    await r.agent.post(`/v1/properties/${h.propertyId}/day-close`).send({ businessDate: '2026-11-02' }).expect(403);
  });

  it('only the owner closes a day past a failed check', async () => {
    const h = await makeHotel();
    const owner = await addUser(h, 'owner');
    await owner.agent.post(`/v1/properties/${h.propertyId}/reservations`).send(reservationBody(h)).expect(201);
    const manager = await addUser(h, 'manager');
    const waivers = { unresolved_arrivals: 'Guest arriving after midnight' };
    await manager.agent.post(`/v1/properties/${h.propertyId}/day-close`).send({ businessDate: '2026-11-02', waivers }).expect(403);
    await owner.agent.post(`/v1/properties/${h.propertyId}/day-close`).send({ businessDate: '2026-11-02', waivers: { unresolved_arrivals: 'late' } }).expect(422);
  });

  it('only the owner and accountant change GST; a manager can read it', async () => {
    const h = await makeHotel();
    const body = { gstStatus: 'registered', gstin: '27AAPFU0939F1ZV', roomSlabs: [{ fromMinor: 0, belowMinor: 750_000, rateBp: 500 }, { fromMinor: 750_000, belowMinor: null, rateBp: 1800 }] };
    const manager = await addUser(h, 'manager');
    await manager.agent.get(`/v1/properties/${h.propertyId}/tax-settings`).expect(200);
    await manager.agent.post(`/v1/properties/${h.propertyId}/tax-settings`).send(body).expect(403);
    const owner = await addUser(h, 'owner');
    const saved = await owner.agent.post(`/v1/properties/${h.propertyId}/tax-settings`).send(body).expect(201);
    expect(saved.body).toMatchObject({ gstStatus: 'registered', gstin: '27AAPFU0939F1ZV' });
    const accountant = await addUser(h, 'accountant');
    await accountant.agent.post(`/v1/properties/${h.propertyId}/tax-settings`).send({ gstStatus: 'not_registered' }).expect(201);
  });

  it('accountant reads the ledger but cannot move a guest', async () => {
    const h = await makeHotel();
    const a = await addUser(h, 'accountant');
    await a.agent.get(`/v1/properties/${h.propertyId}/ledger/trial-balance`).expect(200);
    await a.agent.post(`/v1/properties/${h.propertyId}/items/${randomUUID()}/move`).send({ expectedVersion: 1 }).expect(403);
  });

  it('revenue manager changes prices but cannot read a folio', async () => {
    const h = await makeHotel();
    const rev = await addUser(h, 'revenue');
    await rev.agent.post(`/v1/properties/${h.propertyId}/pricing/preview`).send({ scope: { from: '2026-11-10', to: '2026-11-11' }, operation: { type: 'add', valueMinor: 100 } }).expect(201);
    await rev.agent.get(`/v1/properties/${h.propertyId}/folios/${randomUUID()}`).expect(403);
  });

  it('only a manager role may override a not-ready room', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    const created = await manager.agent.post(`/v1/properties/${h.propertyId}/reservations`).send(reservationBody(h)).expect(201);
    const detail = await manager.agent.get(`/v1/properties/${h.propertyId}/reservations/${created.body.reservationId}`).expect(200);
    await testAdmin().query(`UPDATE rooms SET condition = 'dirty' WHERE id = $1`, [detail.body.items[0].rooms[0].id]);
    const desk = await addUser(h, 'reception');
    await desk.agent.post(`/v1/properties/${h.propertyId}/reservations/${created.body.reservationId}/check-in`).send({ expectedVersion: detail.body.version }).expect(409);
    await desk.agent.post(`/v1/properties/${h.propertyId}/reservations/${created.body.reservationId}/check-in`).send({ expectedVersion: detail.body.version, overrideReason: 'Guest waiting' }).expect(403);
    await manager.agent.post(`/v1/properties/${h.propertyId}/reservations/${created.body.reservationId}/check-in`).send({ expectedVersion: detail.body.version, overrideReason: 'Guest waiting' }).expect(201);
  });
});

describe('contract', () => {
  it('returns field-level validation errors', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    const res = await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).send({ source: 'walk_in', guest: { fullName: '' }, items: [], idempotencyKey: randomUUID() }).expect(422);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.fields.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(['guest.fullName', 'items']));
  });

  it('maps a version conflict to 409 and rejects a reused idempotency key with 422', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    const body = reservationBody(h);
    const created = await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).send(body).expect(201);
    await m.agent.post(`/v1/properties/${h.propertyId}/reservations`).send({ ...body, guest: { fullName: 'Different' } }).expect(422);
    await m.agent.post(`/v1/properties/${h.propertyId}/reservations/${created.body.reservationId}/cancel`).send({ expectedVersion: 99, reason: 'Stale' }).expect(409);
  });

  it('does not leak internals on an unexpected error', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    const res = await m.agent.get(`/v1/properties/${h.propertyId}/reservations/not-a-uuid`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|postgres|stack/i);
  });
});

describe('the operating loop over HTTP', () => {
  it('books, checks in, charges, collects, checks out, cleans and closes', async () => {
    const h = await makeHotel();
    const m = await addUser(h, 'manager');
    const base = `/v1/properties/${h.propertyId}`;
    const booked = await m.agent.post(`${base}/reservations`).send(reservationBody(h)).expect(201);
    let detail = (await m.agent.get(`${base}/reservations/${booked.body.reservationId}`).expect(200)).body;
    expect(detail.items[0].rooms).toHaveLength(1);

    const checkedIn = await m.agent.post(`${base}/reservations/${detail.id}/check-in`).send({ expectedVersion: detail.version }).expect(201);
    expect(checkedIn.body.status).toBe('checked_in');

    await m.agent.post(`${base}/folios/${booked.body.folioId}/addons`).send({ sourceLineId: randomUUID(), description: 'Laundry', netMinor: 50_000, serviceDate: '2026-11-02' }).expect(201);
    const preview = await m.agent.get(`${base}/reservations/${detail.id}/checkout-preview?departure=2026-11-03`).expect(200);
    expect(preview.body.balanceDueMinor).toBe(336_000 + 59_000);

    await m.agent.post(`${base}/folios/${booked.body.folioId}/payments`).send({ method: 'upi', amountMinor: preview.body.balanceDueMinor, reference: 'UTR1', idempotencyKey: randomUUID() }).expect(201);
    detail = (await m.agent.get(`${base}/reservations/${detail.id}`).expect(200)).body;
    const out = await m.agent.post(`${base}/reservations/${detail.id}/check-out`).send({ expectedVersion: detail.version, disposition: 'settled', departure: '2026-11-03' }).expect(201);
    expect(out.body.status).toBe('checked_out');

    const tasks = (await m.agent.get(`${base}/tasks`).expect(200)).body;
    expect(tasks).toHaveLength(1);
    let task = (await m.agent.post(`${base}/tasks/${tasks[0].id}/transition`).send({ expectedVersion: tasks[0].version, status: 'cleaning' }).expect(201)).body;
    task = (await m.agent.post(`${base}/tasks/${tasks[0].id}/transition`).send({ expectedVersion: task.version, status: 'clean' }).expect(201)).body;
    task = (await m.agent.post(`${base}/tasks/${tasks[0].id}/transition`).send({ expectedVersion: task.version, status: 'inspected' }).expect(201)).body;
    expect(task.roomCondition).toBe('ready');

    const close = await m.agent.post(`${base}/day-close`).send({ businessDate: '2026-11-02' }).expect(201);
    expect(close.body).toMatchObject({ status: 'closed', nextBusinessDate: '2026-11-03' });
    const snapshot = (await m.agent.get(`${base}/day-close/2026-11-02`).expect(200)).body;
    expect(snapshot.controlTotals.chargesGrossMinor).toBe(336_000 + 59_000);
    expect(snapshot.controlTotals.journalDebitMinor).toBe(snapshot.controlTotals.journalCreditMinor);

    const csv = await m.agent.get(`${base}/reports/sales.csv?from=2026-11-02&to=2026-11-03`).expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain('Asia/Kolkata');
    expect(csv.text).toContain('Recognized room revenue');
  });
});

describe('public website routing', () => {
  async function publishedSite(h: TestHotel, host: string) {
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: host.replace(/[^a-z0-9]/g, '-'), merchantRef: `m-${host}`, content: { heading: `Welcome to ${host}` } });
    await addSiteDomain(h.ctx, { siteId: site.id, host, verified: true });
    await publishSite(h.ctx, { siteId: site.id, version: 1 });
    return site;
  }

  it('resolves the tenant from a verified host, never from a browser-supplied ID', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    await publishedSite(a, `a-${a.tenantId.slice(0, 8)}.test`);
    await publishedSite(b, `b-${b.tenantId.slice(0, 8)}.test`);
    const res = await request(server).get(`/v1/public/site?tenantId=${b.tenantId}`).set('X-Site-Host', `a-${a.tenantId.slice(0, 8)}.test`).expect(200);
    expect(res.body.content.heading).toContain(`a-${a.tenantId.slice(0, 8)}`);
    expect(JSON.stringify(res.body)).not.toContain(b.tenantId);
  });

  it('returns not found for an unknown or unverified host', async () => {
    const h = await makeHotel();
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `u-${h.tenantId.slice(0, 8)}`, merchantRef: 'm', content: {} });
    const host = `unverified-${h.tenantId.slice(0, 8)}.test`;
    await addSiteDomain(h.ctx, { siteId: site.id, host, verified: false });
    await publishSite(h.ctx, { siteId: site.id, version: 1 });
    await request(server).get('/v1/public/site').set('X-Site-Host', host).expect(404);
    await request(server).get('/v1/public/site').set('X-Site-Host', 'nope.test').expect(404);
  });

  it('a quote from one site cannot be booked through another', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const hostA = `qa-${a.tenantId.slice(0, 8)}.test`;
    const hostB = `qb-${b.tenantId.slice(0, 8)}.test`;
    await publishedSite(a, hostA);
    await publishedSite(b, hostB);
    const search = (await request(server).get('/v1/public/search?checkIn=2026-11-10&checkOut=2026-11-11&adults=1').set('X-Site-Host', hostA).expect(200)).body;
    const offer = search.offers[0];
    const quote = (await request(server).post('/v1/public/quotes').set('X-Site-Host', hostA).send({ productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1 }).expect(201)).body;
    await request(server).post('/v1/public/bookings').set('X-Site-Host', hostB).send({ quoteId: quote.id, guest: { fullName: 'X', phone: '9800000000', email: 'x@example.test' } }).expect(404);
  });

  it('completes a booking through the simulated gateway and verifies its signature', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const host = `pay-${h.tenantId.slice(0, 8)}.test`;
    await publishedSite(h, host);
    const search = (await request(server).get('/v1/public/search?checkIn=2026-11-10&checkOut=2026-11-11&adults=1').set('X-Site-Host', host).expect(200)).body;
    expect(search.offers[0]).toMatchObject({ available: 1 });
    const offer = search.offers[0];
    const quote = (await request(server).post('/v1/public/quotes').set('X-Site-Host', host).send({ productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1 }).expect(201)).body;
    const booking = (await request(server).post('/v1/public/bookings').set('X-Site-Host', host).send({ quoteId: quote.id, guest: { fullName: 'Web Guest', phone: '9800000000', email: 'guest@example.test' } }).expect(201)).body;
    expect(booking.simulated).toBe(true);

    const statusBefore = (await request(server).get(`/v1/public/bookings/${booking.paymentIntentId}`).set('X-Site-Host', host).expect(200)).body;
    expect(statusBefore).toMatchObject({ state: 'awaiting_payment', reservationCode: null });

    const gateway = new SimulatedPaymentGateway('test-simulator-secret');
    const event = { type: 'payment.captured', providerPaymentId: `pay_${randomUUID()}`, providerOrderId: booking.providerOrderId, merchantRef: booking.merchantRef, amountMinor: booking.amountMinor, currency: booking.currency };
    const raw = JSON.stringify(event);
    await request(server).post('/v1/webhooks/payments/simulator').set('Content-Type', 'application/json').set('X-Signature', 'bad').send(raw).expect(401);
    await request(server).post('/v1/webhooks/payments/simulator').set('Content-Type', 'application/json').set('X-Signature', gateway.sign(raw)).send(raw).expect(201);
    await request(server).post('/v1/webhooks/payments/simulator').set('Content-Type', 'application/json').set('X-Signature', gateway.sign(raw)).send(raw).expect(201);
    const after = (await request(server).get(`/v1/public/bookings/${booking.paymentIntentId}`).set('X-Site-Host', host).expect(200)).body;
    expect(after.state).toBe('confirmed');
    expect(after.reservationCode).toMatch(/^SO-/);
  });

  it('booking status is scoped to the site that created it', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const hostA = `sa-${a.tenantId.slice(0, 8)}.test`;
    const hostB = `sb-${b.tenantId.slice(0, 8)}.test`;
    await publishedSite(a, hostA);
    await publishedSite(b, hostB);
    const search = (await request(server).get('/v1/public/search?checkIn=2026-11-10&checkOut=2026-11-11&adults=1').set('X-Site-Host', hostA).expect(200)).body;
    const offer = search.offers[0];
    const quote = (await request(server).post('/v1/public/quotes').set('X-Site-Host', hostA).send({ productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1 }).expect(201)).body;
    const booking = (await request(server).post('/v1/public/bookings').set('X-Site-Host', hostA).send({ quoteId: quote.id, guest: { fullName: 'A', phone: '9800000000', email: 'a@example.test' } }).expect(201)).body;
    await request(server).get(`/v1/public/bookings/${booking.paymentIntentId}`).set('X-Site-Host', hostB).expect(404);
  });
});

describe('channel webhook', () => {
  it('authenticates the sender, stores the event durably and acknowledges without processing inline', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, c.id);
    const gateway = new SimulatedPaymentGateway('test-simulator-secret');
    const body = JSON.stringify({ eventKey: 'evt-1', externalReservationId: 'BK-9', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 } });
    await request(server).post(`/v1/webhooks/channels/${c.id}`).set('Content-Type', 'application/json').set('X-Signature', 'bad').send(body).expect(401);
    const ok = await request(server).post(`/v1/webhooks/channels/${c.id}`).set('Content-Type', 'application/json').set('X-Signature', gateway.sign(`${c.id}.${body}`)).send(body).expect(201);
    expect(ok.body.status).toBe('received');
    const unknown = randomUUID();
    await request(server).post(`/v1/webhooks/channels/${unknown}`).set('Content-Type', 'application/json').set('X-Signature', gateway.sign(`${unknown}.${body}`)).send(body).expect(404);
  });

  it('refuses a stay that ends before it starts', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    const gateway = new SimulatedPaymentGateway('test-simulator-secret');
    const body = JSON.stringify({ eventKey: 'evt-bad', externalReservationId: 'BK-2', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-10', adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 } });
    const res = await request(server).post(`/v1/webhooks/channels/${c.id}`).set('Content-Type', 'application/json').set('X-Signature', gateway.sign(`${c.id}.${body}`)).send(body);
    expect(res.status).toBe(422);
  });

  it('an event signed for one connection cannot be replayed at another', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const ca = await createConnection(a.ctx, { propertyId: a.propertyId, provider: 'simulator', displayName: 'A' });
    const cb = await createConnection(b.ctx, { propertyId: b.propertyId, provider: 'simulator', displayName: 'B' });
    const gateway = new SimulatedPaymentGateway('test-simulator-secret');
    const body = JSON.stringify({ eventKey: 'evt-replay', externalReservationId: 'BK-1', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 } });
    await request(server).post(`/v1/webhooks/channels/${cb.id}`).set('Content-Type', 'application/json').set('X-Signature', gateway.sign(`${ca.id}.${body}`)).send(body).expect(401);
  });
});
