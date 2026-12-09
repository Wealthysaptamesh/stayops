import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, assertSafeBinding } from '../src/app';
import type { ApiConfig } from '../src/access';
import { clientKeyFor, MemoryRateLimiter, normalizeAddress } from '../src/rate-limit';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { addSiteDomain, createSite, publishSite } from '../../../packages/services/src/website/sites';

let h: TestHotel;
let host: string;
const apps: INestApplication[] = [];

async function build(over: Partial<ApiConfig> = {}): Promise<Parameters<typeof request>[0]> {
  const { db } = await testDb();
  const app = await createApp({ db, clock: h.clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1, ...over });
  await app.init();
  apps.push(app);
  return app.getHttpServer();
}

async function makeUser(hotel: TestHotel, role = 'manager') {
  const subject = `test:${role}:${randomUUID()}`;
  const admin = testAdmin();
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, `${role}@example.test`, role]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [hotel.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [hotel.tenantId, members[0]!.id, hotel.propertyId, role]);
  return subject;
}

beforeAll(async () => {
  h = await makeHotel({ rooms: { STD: 4 } });
  host = `security-${randomUUID().slice(0, 8)}.test`;
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: host.replace(/[^a-z0-9]/g, '-'), merchantRef: `m-${host}`, content: { heading: 'Test' } });
  await addSiteDomain(h.ctx, { siteId: site.id, host, verified: true });
  await publishSite(h.ctx, { siteId: site.id, version: 1 });
});

afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await closeTestDb();
});

const site = (server: Parameters<typeof request>[0], from?: string) => {
  const r = request(server).get('/v1/public/site').set('X-Site-Host', host);
  return from ? r.set('X-Forwarded-For', from) : r;
};

const exhaust = async (send: () => PromiseLike<{ status: number }>, limit: number) => {
  for (let i = 0; i < limit; i += 50) await Promise.all(Array.from({ length: Math.min(50, limit - i) }, () => send()));
};

describe('rate limits belong to the client', () => {
  it('one visitor using up their budget does not touch another visitor', async () => {
    const server = await build({ rateLimitScale: 0.1 });
    await exhaust(() => site(server, '203.0.113.1'), 30);
    const blocked = await site(server, '203.0.113.1');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    expect((blocked.body as { error: { code: string } }).error.code).toBe('throttled');
    await site(server, '203.0.113.2').expect(200);
  });

  it('a flood of searches does not lock out sign-in, even from the same address', async () => {
    const subject = await makeUser(h);
    const server = await build({ rateLimitScale: 0.1 });
    await exhaust(() => site(server, '203.0.113.3'), 31);
    await site(server, '203.0.113.3').expect(429);
    await request(server).post('/v1/auth/dev-sign-in').set('X-Forwarded-For', '203.0.113.3').send({ subject }).expect(201);
  });

  it('repeated sign-ins are limited per client, and nobody else is locked out', async () => {
    const subject = await makeUser(h);
    const server = await build({ rateLimitScale: 0.1 });
    const attempt = (from: string) => request(server).post('/v1/auth/dev-sign-in').set('X-Forwarded-For', from).send({ subject: 'nobody' });
    for (let i = 0; i < 2; i++) await attempt('203.0.113.4').expect(401);
    await attempt('203.0.113.4').expect(429);
    await request(server).post('/v1/auth/dev-sign-in').set('X-Forwarded-For', '203.0.113.5').send({ subject }).expect(201);
  });

  it('quotes have a much smaller budget than reads', async () => {
    const server = await build({ rateLimitScale: 0.1 });
    const quote = () => request(server).post('/v1/public/quotes').set('X-Site-Host', host).set('X-Forwarded-For', '203.0.113.6').send({ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2 });
    for (let i = 0; i < 3; i++) await quote().expect(201);
    await quote().expect(429);
    await site(server, '203.0.113.6').expect(200);
  });

  it('the tenant budget is a backstop when the addresses are many', async () => {
    const server = await build({ rateLimitScale: 0.01 });
    // Client budget 3, tenant budget 60.
    let throttled = 0;
    for (let i = 0; i < 70; i++) if ((await site(server, `198.51.100.${i}`)).status === 429) throttled++;
    expect(throttled).toBeGreaterThanOrEqual(9);
  });

  it('a limited tenant does not affect another tenant', async () => {
    const other = await makeHotel({ rooms: { STD: 1 } });
    const otherHost = `other-${randomUUID().slice(0, 8)}.test`;
    const s = await createSite(other.ctx, { propertyId: other.propertyId, slug: otherHost.replace(/[^a-z0-9]/g, '-'), merchantRef: `m-${otherHost}`, content: {} });
    await addSiteDomain(other.ctx, { siteId: s.id, host: otherHost, verified: true });
    await publishSite(other.ctx, { siteId: s.id, version: 1 });
    const server = await build({ rateLimitScale: 0.01 });
    for (let i = 0; i < 61; i++) await site(server, `198.51.100.${i}`);
    await site(server, '198.51.100.200').expect(429);
    await request(server).get('/v1/public/site').set('X-Site-Host', otherHost).set('X-Forwarded-For', '198.51.100.201').expect(200);
  });
});

describe('forwarded addresses', () => {
  it('are believed from a trusted proxy', async () => {
    const server = await build({ rateLimitScale: 0.1, trustedProxies: ['loopback'] });
    await exhaust(() => site(server, '203.0.113.10'), 30);
    await site(server, '203.0.113.10').expect(429);
    await site(server, '203.0.113.11').expect(200);
  });

  it('are ignored from anyone else, so changing the header buys no new budget', async () => {
    const server = await build({ rateLimitScale: 0.1, trustedProxies: ['192.0.2.1'] });
    for (let i = 0; i < 30; i++) await site(server, `203.0.113.${i}`).expect(200);
    await site(server, '203.0.113.99').expect(429);
  });

  it('use the address the trusted proxy saw, not what the client wrote further left', async () => {
    const server = await build({ rateLimitScale: 0.1 });
    await exhaust(() => site(server, '203.0.113.20'), 30);
    await site(server, 'spoofed-by-client, 203.0.113.20').expect(429);
  });

  it('treat one IPv6 customer as one client', () => {
    expect(normalizeAddress('2001:db8:1:2:aaaa::1')).toBe(normalizeAddress('2001:db8:1:2:bbbb::2'));
    expect(normalizeAddress('2001:db8:1:2::1')).not.toBe(normalizeAddress('2001:db8:1:3::1'));
    expect(normalizeAddress('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientKeyFor('203.0.113.9', 's')).toBe(clientKeyFor('::ffff:203.0.113.9', 's'));
    expect(clientKeyFor('203.0.113.9', 's')).not.toContain('203.0.113.9');
  });
});

describe('anonymous holds', () => {
  const quote = async (server: Parameters<typeof request>[0], from: string) => (await request(server).post('/v1/public/quotes').set('X-Site-Host', host).set('X-Forwarded-For', from).send({ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-12-01', checkOut: '2026-12-03', adults: 2 }).expect(201)).body as { id: string };
  const book = (server: Parameters<typeof request>[0], from: string, quoteId: string) => request(server).post('/v1/public/bookings').set('X-Site-Host', host).set('X-Forwarded-For', from).send({ quoteId, guest: { fullName: 'Web Guest', phone: '9800000000', email: 'guest@example.test' } });

  it('one visitor cannot hoard rooms, and is told why', async () => {
    const server = await build({ rateLimitScale: 1000, holdLimits: { perClient: 1, shareOfRooms: 1 } });
    await book(server, '203.0.113.30', (await quote(server, '203.0.113.30')).id).expect(201);
    const second = await book(server, '203.0.113.30', (await quote(server, '203.0.113.30')).id).expect(429);
    expect((second.body as { error: { code: string; message: string } }).error.code).toBe('too_many_holds');
    await book(server, '203.0.113.31', (await quote(server, '203.0.113.31')).id).expect(201);
  });
});

describe('the payment simulator', () => {
  it('is not reachable when payments are off, and booking says why', async () => {
    const server = await build({ paymentProvider: 'none', rateLimitScale: 1000 });
    await request(server).post('/v1/public/simulator/pay').set('X-Site-Host', host).send({ paymentIntentId: randomUUID(), outcome: 'captured' }).expect(404);
    await request(server).post('/v1/webhooks/payments/simulator').send({}).expect(404);
    await request(server).post(`/v1/webhooks/channels/${randomUUID()}`).send({}).expect(404);
    const quote = (await request(server).post('/v1/public/quotes').set('X-Site-Host', host).send({ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-12-10', checkOut: '2026-12-11', adults: 2 }).expect(201)).body as { id: string };
    const booking = await request(server).post('/v1/public/bookings').set('X-Site-Host', host).send({ quoteId: quote.id, guest: { fullName: 'Web Guest', phone: '9800000000', email: 'guest@example.test' } }).expect(503);
    expect((booking.body as { error: { code: string } }).error.code).toBe('payments_unavailable');
    const siteBody = (await site(server).expect(200)).body as { paymentsSimulated: boolean; onlinePayment: string };
    expect(siteBody.paymentsSimulated).toBe(false);
    // No gateway: the booking site offers pay at the hotel, never online payment.
    expect(siteBody.onlinePayment).toBe('unavailable');
  });

  it('refuses to listen off this machine, whatever NODE_ENV says', () => {
    for (const listen of ['0.0.0.0', '::', '203.0.113.10']) expect(() => assertSafeBinding(listen, 'oidc', 'simulator')).toThrow(/payment simulator/);
    expect(() => assertSafeBinding('127.0.0.1', 'oidc', 'simulator')).not.toThrow();
    expect(() => assertSafeBinding('0.0.0.0', 'oidc', 'none')).not.toThrow();
  });
});

describe('the account picker', () => {
  it('refuses a foreign origin', async () => {
    const subject = await makeUser(h);
    const server = await build({ rateLimitScale: 1000 });
    await request(server).post('/v1/auth/dev-sign-in').set('Origin', 'https://evil.example').send({ subject }).expect(403);
    await request(server).post('/v1/auth/dev-sign-in').set('Origin', 'http://localhost:3000').send({ subject }).expect(201);
  });

  it('reports the mode without describing any account', async () => {
    const server = await build({ rateLimitScale: 1000 });
    const res = await request(server).get('/v1/auth/config').expect(200);
    expect(res.body).toEqual({ mode: 'simulated' });
  });
});

describe('response headers', () => {
  it('protect every API response', async () => {
    const server = await build({ rateLimitScale: 1000 });
    for (const res of [await site(server), await request(server).get('/v1/auth/session')]) {
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['strict-transport-security']).toBeUndefined();
    }
  });

  it('insist on HTTPS only on an HTTPS deployment', async () => {
    const server = await build({ https: true, rateLimitScale: 1000 });
    expect((await site(server)).headers['strict-transport-security']).toContain('max-age=31536000');
  });
});

describe('error responses and logs', () => {
  it('a malformed body says so without echoing the parser', async () => {
    const server = await build({ rateLimitScale: 1000 });
    const res = await request(server).post('/v1/public/quotes').set('X-Site-Host', host).set('Content-Type', 'application/json').send('{"guest":"secret-value').expect(400);
    expect((res.body as { error: { message: string } }).error.message).toBe('The request body is not valid JSON');
    expect(JSON.stringify(res.body)).not.toContain('secret-value');
  });

  it('a failed database statement logs no bound values and returns none', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await build({ rateLimitScale: 1000, db: new Proxy((await testDb()).db, { get: (target, key, receiver) => (key === 'execute' ? async () => { throw Object.assign(new Error('Failed query: SELECT 1\nparams: guest@example.test,+91 98000 00000'), { query: 'SELECT 1', params: ['guest@example.test', '+91 98000 00000'], cause: Object.assign(new Error('value "guest@example.test" is bad'), { code: '22P02', routine: 'parser' }) }); } : Reflect.get(target, key, receiver)) }) as ApiConfig['db'] });
    const res = await site(server).expect(500);
    expect(JSON.stringify(res.body)).not.toMatch(/guest@example|98000/);
    const text = logged.mock.calls.flat().join('\n');
    expect(text).toContain('22P02');
    expect(text).not.toMatch(/guest@example|98000/);
    logged.mockRestore();
  });
});

describe('the in-memory limiter', () => {
  it('counts per key and resets after the window', async () => {
    const limiter = new MemoryRateLimiter();
    expect(await limiter.hit('a', 2, 20)).toBe(true);
    expect(await limiter.hit('a', 2, 20)).toBe(true);
    expect(await limiter.hit('a', 2, 20)).toBe(false);
    expect(await limiter.hit('b', 2, 20)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(await limiter.hit('a', 2, 20)).toBe(true);
  });
});
