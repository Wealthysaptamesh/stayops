import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Role } from '@stayops/domain';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startClerkTestApi, type ClerkTestApi } from '../../../test-support/clerk-test-api';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { startOidcTestIssuer, type OidcTestIssuer } from '../../../test-support/oidc-test-issuer';
import { createApp } from '../src/app';
import { externalSubject } from '../src/oidc';

// Clerk's ID tokens carry no MFA claim, so with OIDC_MFA_SOURCE=clerk the API asks Clerk's Backend API instead.
const secret = 'test-session-secret-for-clerk-mfa-tests';
const APP_BASE = 'http://localhost:3000';

let issuer: OidcTestIssuer;
let clerk: ClerkTestApi;
let app: INestApplication;
let server: Parameters<typeof request>[0];
let h: TestHotel;

async function linkUser(role: Role) {
  const sub = `user_${randomUUID().replace(/-/g, '')}`;
  const admin = testAdmin();
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [externalSubject(issuer.issuer, sub), `${role}@example.test`, `Test ${role}`]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [h.tenantId, members[0]!.id, h.propertyId, role]);
  return { sub, userId: users[0]!.id };
}

async function signIn(login: { sub: string; amr?: string[] }) {
  const agent = request.agent(server);
  issuer.next = login;
  const started = await agent.get('/v1/auth/oidc/start').expect(302);
  const { query } = await issuer.authorize(started.headers.location as string);
  const back = await agent.get(`/v1/auth/oidc/callback?${query}`).expect(302);
  return { agent, location: back.headers.location as string };
}

beforeAll(async () => {
  issuer = await startOidcTestIssuer();
  clerk = await startClerkTestApi();
  const { db } = await testDb();
  h = await makeHotel({ rooms: { STD: 2 } });
  app = await createApp({
    db,
    clock: h.clock,
    sessionSecret: secret,
    identityProvider: 'oidc',
    simulatorPaymentSecret: 'x',
    allowedOrigins: [APP_BASE],
    rateLimitScale: 1000,
    oidc: {
      issuer: issuer.issuer,
      clientId: issuer.clientId,
      clientSecret: issuer.clientSecret,
      appBaseUrl: APP_BASE,
      mfaRoles: ['owner', 'manager', 'accountant'],
      mfaAmr: [],
      mfaAcr: [],
      allowInsecureIssuer: true,
      clerk: { apiUrl: clerk.url, secretKey: clerk.secretKey },
    },
  });
  await app.init();
  server = app.getHttpServer();
});

beforeEach(() => {
  clerk.failWith = null;
  clerk.requests.length = 0;
});

afterAll(async () => {
  await app.close();
  await clerk.close();
  await issuer.close();
  await closeTestDb();
});

describe('MFA proven through Clerk', () => {
  it('signs in a manager whose Clerk account has a second factor, and records MFA on the session', async () => {
    const user = await linkUser('manager');
    clerk.users.set(user.sub, { twoFactorEnabled: true });
    const { agent, location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/`);
    expect((await agent.get('/v1/auth/session').expect(200)).body.mfa).toBe(true);
    await agent.get(`/v1/properties/${h.propertyId}/ledger/trial-balance`).expect(200);
  });

  it('asks Clerk about exactly that user, with the secret key', async () => {
    const user = await linkUser('owner');
    clerk.users.set(user.sub, { twoFactorEnabled: true });
    await signIn({ sub: user.sub });
    expect(clerk.requests).toEqual([{ path: `/v1/users/${user.sub}`, authorization: `Bearer ${clerk.secretKey}` }]);
  });

  it('refuses a manager whose Clerk account has no second factor', async () => {
    const user = await linkUser('manager');
    clerk.users.set(user.sub, { twoFactorEnabled: false });
    const { agent, location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/sign-in?error=mfa_required`);
    await agent.get('/v1/auth/session').expect(401);
  });

  it('refuses an accountant Clerk does not know', async () => {
    const user = await linkUser('accountant');
    const { location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/sign-in?error=mfa_required`);
  });

  it('refuses rather than guesses when Clerk cannot answer', async () => {
    const user = await linkUser('owner');
    clerk.users.set(user.sub, { twoFactorEnabled: true });
    clerk.failWith = 503;
    const { agent, location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/sign-in?error=unavailable`);
    await agent.get('/v1/auth/session').expect(401);
  });

  it('does not ask Clerk for a role that needs no MFA, so an outage at Clerk does not stop the front desk', async () => {
    const user = await linkUser('reception');
    clerk.failWith = 503;
    const { agent, location } = await signIn({ sub: user.sub });
    expect(location).toBe(`${APP_BASE}/`);
    expect(clerk.requests).toHaveLength(0);
    expect((await agent.get('/v1/auth/session').expect(200)).body.mfa).toBe(false);
  });
});
