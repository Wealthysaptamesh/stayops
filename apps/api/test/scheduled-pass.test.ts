import 'reflect-metadata';
// Background work without a paid server: Upstash QStash calls this endpoint on a schedule, signed with a JWT in
// Upstash-Signature (HS256, claims iss, sub = the destination URL, exp, nbf, and body = base64url SHA-256 of the
// raw body). The API runs one pass of the same cycle the worker runs. Anything not signed by QStash is refused.
import { createHash, createHmac } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { verifyQStashSignature } from '../src/qstash';
import { closeTestDb, makeHotel, testDb, type TestHotel } from '../../../test-support/fixtures';
import { createGroupBlock, getGroup } from '../../../packages/services/src/groups';

const CURRENT = 'sig_current_test_key';
const NEXT = 'sig_next_test_key';
const URL_ = 'https://app.stayops.test/api/internal/cycle';

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function sign(body: string, key = CURRENT, claims: Record<string, unknown> = {}, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: 'Upstash', sub: URL_, iat: nowSeconds, nbf: nowSeconds, exp: nowSeconds + 300, jti: 'jwt_test', body: `${b64url(createHash('sha256').update(body).digest())}=`, ...claims }));
  const signature = b64url(createHmac('sha256', key).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${signature}`;
}

describe('checking a QStash signature', () => {
  const now = 1_800_000_000;
  const check = (token: string | undefined, body = '{}') => verifyQStashSignature({ token, rawBody: body, destinationUrl: URL_, keys: [CURRENT, NEXT], nowSeconds: now });

  it('accepts a call signed with the current or the next key', () => {
    expect(check(sign('{}', CURRENT, {}, now))).toEqual({ ok: true });
    expect(check(sign('{}', NEXT, {}, now))).toEqual({ ok: true });
  });

  it('refuses a missing, malformed or wrongly signed token', () => {
    expect(check(undefined)).toMatchObject({ ok: false });
    expect(check('not.a.jwt.at-all')).toMatchObject({ ok: false });
    expect(check(sign('{}', 'someone-else', {}, now))).toMatchObject({ ok: false, reason: expect.stringMatching(/signature/i) });
  });

  it('refuses a token for another address, from another issuer, expired or not yet valid', () => {
    expect(check(sign('{}', CURRENT, { sub: 'https://elsewhere.test/hook' }, now))).toMatchObject({ ok: false, reason: expect.stringMatching(/address/i) });
    expect(check(sign('{}', CURRENT, { iss: 'Someone' }, now))).toMatchObject({ ok: false, reason: expect.stringMatching(/issuer/i) });
    expect(check(sign('{}', CURRENT, { exp: now - 60 }, now))).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/i) });
    expect(check(sign('{}', CURRENT, { nbf: now + 120 }, now))).toMatchObject({ ok: false, reason: expect.stringMatching(/not yet/i) });
  });

  it('refuses a body that is not the one that was signed', () => {
    expect(check(sign('{"a":1}', CURRENT, {}, now), '{"a":2}')).toMatchObject({ ok: false, reason: expect.stringMatching(/body/i) });
  });

  it('refuses a token that names another algorithm', () => {
    const [, payload, signature] = sign('{}', CURRENT, {}, now).split('.');
    expect(check(`${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${payload}.${signature}`)).toMatchObject({ ok: false });
  });
});

describe('the scheduled pass endpoint', () => {
  let app: INestApplication;
  let bare: INestApplication;
  let h: TestHotel;

  beforeAll(async () => {
    const { db } = await testDb();
    h = await makeHotel();
    const base = { db, clock: h.clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 };
    app = await createApp({ ...base, scheduledPass: { signingKeys: [CURRENT, NEXT], destinationUrl: URL_, onlyTenants: [h.tenantId] } });
    await app.init();
    bare = await createApp(base);
    await bare.init();
  });

  afterAll(async () => {
    await app.close();
    await bare.close();
    await closeTestDb();
  });

  const call = (target: INestApplication, token?: string, body = '{}') => {
    const r = request(target.getHttpServer()).post('/v1/internal/cycle').set('Content-Type', 'application/json');
    return (token ? r.set('Upstash-Signature', token) : r).send(body);
  };

  it('runs one pass of background work for a signed call', async () => {
    const { id } = await createGroupBlock(h.ctx, { propertyId: h.propertyId, name: 'Expiring group', contactName: 'Organiser', roomTypeId: h.roomTypes.STD!.id, from: '2026-11-03', to: '2026-11-04', quantity: 1, negotiatedNetMinor: 100_000, releaseOn: '2026-11-03' });
    h.clock.set('2026-11-04T06:30:00Z');
    const res = await call(app, sign('{}'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tenants: 1, properties: 1, errors: 0 });
    expect((await getGroup(h.ctx, id)).status).toBe('released');
  });

  it('logs where the time went, in one line that names no hotel', async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
    try {
      expect((await call(app, sign('{}'))).status).toBe(200);
    } finally {
      log.mockRestore();
    }
    const timing = lines.filter((l) => l.startsWith('Scheduled pass took'));
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatch(/^Scheduled pass took \d+ ms: signature \d+ ms, pass \d+ ms \(tenants \d+, properties \d+, pull \d+, inbound \d+, holds \d+, groups \d+, outbox \d+, requeue \d+, publish \d+, notify \d+, escalate \d+\); 1 tenants, 1 properties, 0 errors; server up \d+ s$/);
    expect(timing[0]).not.toContain(h.tenantId);
    expect(timing[0]).not.toContain(h.propertyId);
  });

  it('refuses an unsigned or wrongly signed call', async () => {
    expect((await call(app)).status).toBe(401);
    expect((await call(app, sign('{}', 'someone-else'))).status).toBe(401);
  });

  it('does not exist where no scheduler is configured', async () => {
    expect((await call(bare, sign('{}'))).status).toBe(404);
  });
});
