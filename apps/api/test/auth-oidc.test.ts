import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Role } from '@stayops/domain';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { startOidcTestIssuer, type OidcTestIssuer } from '../../../test-support/oidc-test-issuer';
import { sessionCookieName } from '../src/access';
import { createApp } from '../src/app';
import { baseCookie } from '../src/auth.controller';
import { externalSubject, LOGIN_HINT_COOKIE, mfaProven, OidcService, openTransaction, safeReturnPath, sealTransaction, TRANSACTION_COOKIE } from '../src/oidc';

const secret = 'test-session-secret-for-oidc-tests-only';
const APP_BASE = 'http://localhost:3000';

let issuer: OidcTestIssuer;
let app: INestApplication;
let server: Parameters<typeof request>[0];
let h: TestHotel;

const oidcSettings = () => ({ issuer: issuer.issuer, clientId: issuer.clientId, clientSecret: issuer.clientSecret, appBaseUrl: APP_BASE, mfaRoles: ['owner', 'manager', 'accountant'] as Role[], mfaAmr: ['mfa'], mfaAcr: [], selectAccount: true, allowInsecureIssuer: true });

async function linkUser(role: Role, tenantHotel: TestHotel = h) {
  const sub = `sub-${randomUUID()}`;
  const admin = testAdmin();
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [externalSubject(issuer.issuer, sub), `${role}@example.test`, `Test ${role}`]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [tenantHotel.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [tenantHotel.tenantId, members[0]!.id, tenantHotel.propertyId, role]);
  return { sub, userId: users[0]!.id, membershipId: members[0]!.id };
}

/** Runs the whole redirect dance through a cookie-keeping agent, as a browser would. */
async function signIn(login: Parameters<typeof Object.assign>[1], returnTo?: string, agent = request.agent(server)) {
  issuer.next = login as typeof issuer.next;
  const started = await agent.get(`/v1/auth/oidc/start${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`).expect(302);
  const { query } = await issuer.authorize(started.headers.location as string);
  const back = await agent.get(`/v1/auth/oidc/callback?${query}`).expect(302);
  return { agent, location: back.headers.location as string, cookies: back.headers['set-cookie'] as unknown as string[] | undefined };
}

beforeAll(async () => {
  issuer = await startOidcTestIssuer();
  const { db } = await testDb();
  h = await makeHotel({ rooms: { STD: 2 } });
  app = await createApp({ db, clock: h.clock, sessionSecret: secret, identityProvider: 'oidc', simulatorPaymentSecret: 'x', allowedOrigins: [APP_BASE], oidc: oidcSettings(), rateLimitScale: 1000 });
  await app.init();
  server = app.getHttpServer();
});

afterAll(async () => {
  await app.close();
  await issuer.close();
  await closeTestDb();
});

describe('signing in with an identity provider', () => {
  it('gives a linked user a session that passes the normal checks', async () => {
    const user = await linkUser('reception');
    const { agent, location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/`);
    const session = await agent.get('/v1/auth/session').expect(200);
    expect(session.body.identityProvider).toBe('oidc');
    expect(session.body.userId).toBe(user.userId);
    await agent.get(`/v1/properties/${h.propertyId}/reservations`).expect(200);
  });

  it('keeps local roles authoritative: the provider proves who, not what', async () => {
    const user = await linkUser('housekeeper');
    const { agent } = await signIn({ sub: user.sub });
    await agent.get(`/v1/properties/${h.propertyId}/ledger/trial-balance`).expect(403);
  });

  it('refuses someone the hotel has not linked, and creates no session', async () => {
    const { agent, location } = await signIn({ sub: `stranger-${randomUUID()}` });
    expect(location).toBe(`${APP_BASE}/sign-in?error=not_linked`);
    await agent.get('/v1/auth/session').expect(401);
  });

  it('records the subject of an unlinked sign-in, so the hotel can link that person', async () => {
    const sub = `newcomer-${randomUUID()}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { location } = await signIn({ sub });
      expect(location).toBe(`${APP_BASE}/sign-in?error=not_linked`);
      expect(warn.mock.calls.map((args) => args.join(' ')).join('\n')).toContain(externalSubject(issuer.issuer, sub));
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a linked person whose membership is disabled', async () => {
    const user = await linkUser('reception');
    await testAdmin().query(`UPDATE memberships SET status = 'disabled' WHERE id = $1`, [user.membershipId]);
    const { location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/sign-in?error=no_access`);
  });

  it('a demo subject cannot be reached through the provider', () => {
    expect(externalSubject(issuer.issuer, 'demo:manager')).not.toBe('demo:manager');
  });

  it('removes the account picker', async () => {
    await request(server).post('/v1/auth/dev-sign-in').send({ subject: 'demo:manager' }).expect(404);
    const config = await request(server).get('/v1/auth/config').expect(200);
    expect(config.body).toEqual({ mode: 'oidc' });
  });

  it('removes the transaction cookie once used', async () => {
    const user = await linkUser('reception');
    const { cookies } = await signIn({ sub: user.sub });
    expect((cookies ?? []).some((c) => c.startsWith(`${TRANSACTION_COOKIE}=;`))).toBe(true);
  });

  it('returns to the page that was asked for, but never to another site', async () => {
    const user = await linkUser('reception');
    expect((await signIn({ sub: user.sub }, '/reservations?search=x')).location).toBe(`${APP_BASE}/reservations?search=x`);
    expect((await signIn({ sub: user.sub }, 'https://evil.example/')).location).toBe(`${APP_BASE}/`);
    expect((await signIn({ sub: user.sub }, '//evil.example/')).location).toBe(`${APP_BASE}/`);
  });
});

describe('the configured issuer', () => {
  it('must be exactly what the provider reports, because it is part of every linked subject', async () => {
    const drifted = new OidcService({ ...oidcSettings(), issuer: `${issuer.issuer}/` }, secret);
    await expect(drifted.begin('/', Date.now())).rejects.toThrow('OIDC_ISSUER must be exactly');
  });
});

describe('a missed day close', () => {
  it('reports how many days the business date trails the hotel date, so every screen can say so', async () => {
    const hotel = await makeHotel({ rooms: { STD: 1 } });
    const user = await linkUser('reception', hotel);
    const { agent } = await signIn({ sub: user.sub });
    const daysBehind = async () => ((await agent.get('/v1/auth/session').expect(200)).body.properties as Array<{ propertyId: string; daysBehind: number }>).find((p) => p.propertyId === hotel.propertyId)!.daysBehind;
    const before = await daysBehind();
    const { rows } = await testAdmin().query<{ d: string }>(`UPDATE property_close_state SET business_date = business_date - 3 WHERE property_id = $1 RETURNING business_date::text AS d`, [hotel.propertyId]);
    expect(rows).toHaveLength(1);
    expect(await daysBehind()).toBe(before + 3);
  });
});

describe('returning after sign-in', () => {
  it('never returns to the sign-in page, which would start another sign-in', async () => {
    const user = await linkUser('reception');
    for (const path of ['/sign-in', '/sign-in?error=failed', '/sign-in/continue']) {
      expect((await signIn({ sub: user.sub }, path)).location).toBe(`${APP_BASE}/`);
    }
    expect(safeReturnPath('/sign-ins')).toBe('/sign-ins');
  });
});

describe('remembering who signed in on this browser', () => {
  const hintOf = (location: string) => new URL(location).searchParams.get('login_hint');

  it('asks the provider for the same account next time', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location as string)).toBe(user.sub);
  });

  it('gives no hint to a browser that never signed in', async () => {
    expect(hintOf((await request(server).get('/v1/auth/oidc/start').expect(302)).headers.location as string)).toBeNull();
  });

  it('a refused sign-in leaves no hint', async () => {
    const { agent } = await signIn({ sub: `sub-unlinked-${randomUUID()}` });
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location as string)).toBeNull();
  });

  it('forgets the account on sign-out, so a shared computer can switch', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    await agent.post('/v1/auth/sign-out').expect(200);
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location as string)).toBeNull();
  });

  it('lets a browser with no remembered account choose one, so a shared computer can change person', async () => {
    const started = await request(server).get('/v1/auth/oidc/start').expect(302);
    expect(new URL(started.headers.location as string).searchParams.get('prompt')).toBe('select_account');
  });

  it('goes straight through for the remembered account', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    expect(new URL((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location as string).searchParams.get('prompt')).toBeNull();
  });

  it('forgets the account at sign-out even when the session has already ended', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    await testAdmin().query(`UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1`, [user.userId]);
    await agent.post('/v1/auth/sign-out').expect(200);
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location as string)).toBeNull();
  });

  it('refuses sign-out from another site', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    await agent.post('/v1/auth/sign-out').set('Origin', 'https://evil.example').expect(403);
    await agent.get('/v1/auth/session').expect(200);
  });

  it('ignores a hint that is not a plain identifier', async () => {
    const started = await request(server).get('/v1/auth/oidc/start').set('Cookie', `${LOGIN_HINT_COOKIE}=${encodeURIComponent('a b<x>')}`).expect(302);
    expect(hintOf(started.headers.location as string)).toBeNull();
  });
});

describe('multi-factor sign-in', () => {
  it.each(['owner', 'manager', 'accountant'] as Role[])('a %s without MFA gets no session', async (role) => {
    const user = await linkUser(role);
    const { agent, location } = await signIn({ sub: user.sub, amr: ['pwd'] });
    expect(location).toBe(`${APP_BASE}/sign-in?error=mfa_required`);
    await agent.get('/v1/auth/session').expect(401);
  });

  it('a manager with MFA signs in, and the session records it', async () => {
    const user = await linkUser('manager');
    const { agent, location } = await signIn({ sub: user.sub, amr: ['pwd', 'mfa'] });
    expect(location).toBe(`${APP_BASE}/`);
    expect((await agent.get('/v1/auth/session').expect(200)).body.mfa).toBe(true);
    await agent.get(`/v1/properties/${h.propertyId}/ledger/trial-balance`).expect(200);
  });

  it('a role raised while a session is open has to sign in again with MFA', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub, amr: ['pwd'] });
    await agent.get(`/v1/properties/${h.propertyId}/reservations`).expect(200);
    await testAdmin().query(`UPDATE property_grants SET role = 'manager' WHERE membership_id = $1`, [user.membershipId]);
    await agent.get(`/v1/properties/${h.propertyId}/reservations`).expect(403);
  });

  it('accepts the configured proof and no other', () => {
    const settings = { mfaAmr: ['mfa', 'otp'], mfaAcr: ['urn:mfa'] };
    expect(mfaProven({ amr: ['otp'] }, settings)).toBe(true);
    expect(mfaProven({ acr: 'urn:mfa' }, settings)).toBe(true);
    expect(mfaProven({ amr: ['pwd'] }, settings)).toBe(false);
    expect(mfaProven({ amr: 'mfa' }, settings)).toBe(false);
    expect(mfaProven({}, settings)).toBe(false);
  });
});

describe('a sign-in that should not be believed', () => {
  const expectFailed = async (login: Record<string, unknown>) => {
    const user = await linkUser('reception');
    const { agent, location } = await signIn({ sub: user.sub, ...login });
    expect(location).toBe(`${APP_BASE}/sign-in?error=failed`);
    await agent.get('/v1/auth/session').expect(401);
  };

  it('wrong nonce', () => expectFailed({ wrongNonce: true }));
  it('wrong audience', () => expectFailed({ wrongAudience: true }));
  it('wrong issuer', () => expectFailed({ wrongIssuer: true }));
  it('expired token', () => expectFailed({ expired: true }));
  it('signed by another key', () => expectFailed({ signedByOtherKey: true }));
  it('state missing from the redirect', () => expectFailed({ noState: true }));

  it('state changed in the redirect', async () => {
    const user = await linkUser('reception');
    issuer.next = { sub: user.sub };
    const agent = request.agent(server);
    const started = await agent.get('/v1/auth/oidc/start').expect(302);
    const { query } = await issuer.authorize(started.headers.location as string);
    const changed = new URLSearchParams(query);
    changed.set('state', 'forged');
    const back = await agent.get(`/v1/auth/oidc/callback?${changed}`).expect(302);
    expect(back.headers.location).toBe(`${APP_BASE}/sign-in?error=failed`);
  });

  it('a callback in a browser that never started the sign-in', async () => {
    const user = await linkUser('reception');
    issuer.next = { sub: user.sub };
    const started = await request.agent(server).get('/v1/auth/oidc/start').expect(302);
    const { query } = await issuer.authorize(started.headers.location as string);
    const back = await request(server).get(`/v1/auth/oidc/callback?${query}`).expect(302);
    expect(back.headers.location).toBe(`${APP_BASE}/sign-in?error=expired`);
  });

  it('a code used twice', async () => {
    const user = await linkUser('reception');
    issuer.next = { sub: user.sub };
    const agent = request.agent(server);
    const started = await agent.get('/v1/auth/oidc/start').expect(302);
    const { query } = await issuer.authorize(started.headers.location as string);
    await agent.get(`/v1/auth/oidc/callback?${query}`).expect(302);
    const second = request.agent(server);
    const again = await second.get(`/v1/auth/oidc/callback?${query}`).expect(302);
    expect(again.headers.location).toContain('/sign-in?error=');
    await second.get('/v1/auth/session').expect(401);
  });

  it('a changed transaction cookie does not open', () => {
    const sealed = sealTransaction({ state: 's', nonce: 'n', verifier: 'v', returnTo: '/', expiresAt: Date.now() + 60_000 }, secret);
    expect(openTransaction(sealed, secret, Date.now())?.state).toBe('s');
    const [iv, tag, body] = sealed.split('.') as [string, string, string];
    const flipped = Buffer.from(body, 'base64url');
    flipped[0] = (flipped[0] as number) ^ 1;
    expect(openTransaction(`${iv}.${tag}.${flipped.toString('base64url')}`, secret, Date.now())).toBeNull();
    expect(openTransaction(sealed, 'another-secret', Date.now())).toBeNull();
    expect(openTransaction(sealed, secret, Date.now() + 120_000)).toBeNull();
    expect(openTransaction(undefined, secret, Date.now())).toBeNull();
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', 'evil', 42, undefined, '/ok\r\nSet-Cookie: x=1'])('keeps a return path on this site: %s', (value) => {
    expect(safeReturnPath(value)).toBe('/');
  });
});

describe('revocable sessions', () => {
  it('sign-out ends the session on the server, even if the cookie was copied', async () => {
    const user = await linkUser('reception');
    const { agent, cookies } = await signIn({ sub: user.sub });
    const copied = (cookies ?? []).find((c) => c.startsWith('stayops_session=') && !c.startsWith('stayops_session=;'))!.split(';')[0]!;
    await request(server).get('/v1/auth/session').set('Cookie', copied).expect(200);
    const out = await agent.post('/v1/auth/sign-out').expect(200);
    expect(out.body.logoutUrl).toContain(`${issuer.issuer}/logout`);
    // Back to the signed-out page, which stays put. Plain /sign-in would start signing in again.
    expect(new URL(out.body.logoutUrl as string).searchParams.get('post_logout_redirect_uri')).toBe(`${APP_BASE}/sign-in?signed_out=1`);
    await request(server).get('/v1/auth/session').set('Cookie', copied).expect(401);
  });

  it('one session can be revoked from another, and only your own', async () => {
    const user = await linkUser('reception');
    const other = await linkUser('reception');
    const first = await signIn({ sub: user.sub });
    const second = await signIn({ sub: user.sub });
    const theirs = await signIn({ sub: other.sub });
    const mine = (await second.agent.get('/v1/auth/sessions').expect(200)).body as Array<{ id: string; current: boolean }>;
    const target = mine.find((s) => !s.current)!;
    await theirs.agent.post(`/v1/auth/sessions/${target.id}/revoke`).expect(404);
    await first.agent.get('/v1/auth/session').expect(200);
    await second.agent.post(`/v1/auth/sessions/${target.id}/revoke`).expect(200);
    await first.agent.get('/v1/auth/session').expect(401);
    await second.agent.get('/v1/auth/session').expect(200);
  });

  it('sign out everywhere ends every session', async () => {
    const user = await linkUser('reception');
    const first = await signIn({ sub: user.sub });
    const second = await signIn({ sub: user.sub });
    const res = await second.agent.post('/v1/auth/sign-out-everywhere').expect(200);
    expect(res.body.revoked).toBe(2);
    await first.agent.get('/v1/auth/session').expect(401);
  });

  it('stores only a keyed hash of the token', async () => {
    const user = await linkUser('reception');
    const { cookies } = await signIn({ sub: user.sub });
    const token = (cookies ?? []).find((c) => c.startsWith('stayops_session=') && !c.startsWith('stayops_session=;'))!.split(';')[0]!.split('=')[1]!;
    const { rows } = await testAdmin().query<{ token_hash: string }>(`SELECT token_hash FROM auth_sessions WHERE user_id = $1`, [user.userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toContain(token);
  });

  it('records sign-in in the audit log, without the token', async () => {
    const user = await linkUser('reception');
    await signIn({ sub: user.sub });
    const { rows } = await testAdmin().query<{ action: string; summary: unknown }>(`SELECT action, summary FROM audit_log WHERE entity_type = 'user' AND entity_id = $1`, [user.userId]);
    expect(rows.map((r) => r.action)).toContain('auth.sign_in');
    expect(JSON.stringify(rows)).not.toMatch(/token/i);
  });
});

describe('a production deployment', () => {
  const productionOidc = () => ({ ...oidcSettings(), issuer: 'https://issuer.invalid', allowInsecureIssuer: false });

  it('has no account picker and no payment simulator to reach', async () => {
    const { db } = await testDb();
    const prod = await createApp({ db, clock: h.clock, sessionSecret: secret, identityProvider: 'oidc', simulatorPaymentSecret: '', allowedOrigins: [APP_BASE], production: true, https: true, oidc: productionOidc(), rateLimitScale: 1000 });
    await prod.init();
    try {
      const api = request(prod.getHttpServer());
      await api.post('/v1/auth/dev-sign-in').send({ subject: 'demo:manager' }).expect(404);
      await api.post('/v1/public/simulator/pay').send({}).expect(404);
      await api.post('/v1/webhooks/payments/simulator').send({}).expect(404);
    } finally {
      await prod.close();
    }
  });

  it('refuses a provider at a plain http address', async () => {
    const { db } = await testDb();
    await expect(createApp({ db, clock: h.clock, sessionSecret: secret, identityProvider: 'oidc', simulatorPaymentSecret: '', allowedOrigins: [], production: true, oidc: oidcSettings() })).rejects.toThrow(/insecure/);
  });

  it('refuses the payment simulator', async () => {
    const { db } = await testDb();
    await expect(createApp({ db, clock: h.clock, sessionSecret: secret, identityProvider: 'oidc', simulatorPaymentSecret: 'x', allowedOrigins: [], production: true, paymentProvider: 'simulator', oidc: productionOidc() })).rejects.toThrow(/simulator/);
  });

  it('marks the session cookie so a browser keeps it to this host over HTTPS, away from scripts', () => {
    expect(sessionCookieName({ production: true })).toBe('__Host-stayops_session');
    expect(baseCookie({ production: true })).toEqual({ httpOnly: true, sameSite: 'lax', secure: true, path: '/' });
    expect(sessionCookieName({ production: false })).toBe('stayops_session');
  });
});
