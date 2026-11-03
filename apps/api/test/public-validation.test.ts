import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeBinding, createApp } from '../src/app';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { addSiteDomain, createSite, publishSite } from '../../../packages/services/src/website/sites';
import { createQuote } from '../../../packages/services/src/quotes';

/** Regressions from the end-to-end verification of 2 November 2026. See docs/VERIFICATION.md. */
let app: INestApplication;
let server: Parameters<typeof request>[0];
let h: TestHotel;
const host = `validation-${randomUUID().slice(0, 8)}.test`;

beforeAll(async () => {
  const { db } = await testDb();
  h = await makeHotel({ rooms: { STD: 8 } });
  app = await createApp({ db, clock: h.clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 });
  await app.init();
  server = app.getHttpServer();
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: host.replace(/[^a-z0-9]/g, '-'), merchantRef: `m-${host}`, content: { heading: 'Test' } });
  await addSiteDomain(h.ctx, { siteId: site.id, host, verified: true });
  await publishSite(h.ctx, { siteId: site.id, version: 1 });
});

afterAll(async () => {
  await app.close();
  await closeTestDb();
});

const search = (query: string) => request(server).get(`/v1/public/search?${query}`).set('X-Site-Host', host);
const quote = (over: Record<string, unknown>) => request(server).post('/v1/public/quotes').set('X-Site-Host', host).send({ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0, ...over });

describe('dates that do not exist', () => {
  it.each(['2026-13-45', '2027-02-30', '2026-00-10', '2026-11-31'])('search refuses %s with a validation error', async (checkIn) => {
    const res = await search(`checkIn=${checkIn}&checkOut=2027-03-05&adults=2`).expect(422);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it.each(['2026-13-45', '2027-02-30'])('a quote refuses %s with a validation error', async (checkIn) => {
    const res = await quote({ checkIn, checkOut: '2027-03-05' }).expect(422);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it('a real leap day is accepted as a date', async () => {
    await search('checkIn=2028-02-29&checkOut=2028-03-01&adults=2').expect(200);
  });
});

describe('the public quote route', () => {
  it('refuses inverted dates with a reason', async () => {
    const res = await quote({ checkIn: '2026-11-12', checkOut: '2026-11-10' }).expect(422);
    expect(res.body.error.code).toBe('invalid_dates');
  });

  it('does not sell a corporate rate', async () => {
    await quote({ ratePlanId: h.corporatePlanId }).expect(404);
  });

  it('keeps the 30 night online limit', async () => {
    const res = await quote({ checkOut: '2026-12-12' }).expect(422);
    expect(res.body.error.code).toBe('invalid_dates');
  });

  it('still quotes the public rate', async () => {
    await quote({}).expect(201);
  });
});

describe('the guest contact number', () => {
  const book = async (phone: string) => {
    const q = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 2, children: 0 });
    return request(server).post('/v1/public/bookings').set('X-Site-Host', host).send({ quoteId: q.id, guest: { fullName: 'Web Guest', phone, email: 'guest@example.test' } });
  };

  it.each(['not a phone', 'call me maybe', '++++++', '123-abc-456'])('refuses %s', async (phone) => {
    const res = await book(phone);
    expect(res.status).toBe(422);
    expect(res.body.error.fields.map((f: { path: string }) => f.path)).toContain('guest.phone');
  });

  it.each(['9800000000', '+91 98000 00000', '(022) 2345-6789'])('accepts %s', async (phone) => {
    const res = await book(phone);
    expect(res.status).toBe(201);
  });
});

describe('simulated identity stays on this machine', () => {
  it.each(['127.0.0.1', '::1', 'localhost'])('may listen on %s', (host) => {
    expect(() => assertSafeBinding(host, 'simulated')).not.toThrow();
  });

  it.each(['0.0.0.0', '::', '203.0.113.10', 'hotel.example.com'])('refuses to listen on %s', (host) => {
    expect(() => assertSafeBinding(host, 'simulated')).toThrow(/simulated identity/);
  });
});

describe('the staff date parameters', () => {
  it('a calendar request for a date that does not exist is refused, not a server error', async () => {
    const admin = testAdmin();
    const subject = `test:manager:${randomUUID()}`;
    const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, 'm@example.test', 'M']);
    const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
    await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'manager')`, [h.tenantId, members[0]!.id, h.propertyId]);
    const agent = request.agent(server);
    await agent.post('/v1/auth/dev-sign-in').send({ subject }).expect(201);
    await agent.get(`/v1/properties/${h.propertyId}/calendar?from=2026-13-45&to=2026-13-47`).expect(400);
    await agent.get(`/v1/properties/${h.propertyId}/product-availability?from=2026-13-45&to=2026-13-47`).expect(400);
  });
});
