import { createHmac, randomBytes } from 'node:crypto';
import { schema, withTenant, type Database } from '@stayops/db';
import type { Clock } from '@stayops/domain';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { makeCtx } from './access';
import type { Ctx } from './context';
import { audit, rowsOf } from './support';

const HOUR_MS = 3_600_000;
export const SESSION_ABSOLUTE_MS = 12 * HOUR_MS;
export const SESSION_IDLE_MS = 4 * HOUR_MS;
const TOUCH_INTERVAL_MS = 60_000;
const PRUNE_AFTER_MS = 30 * 24 * HOUR_MS;

export type SessionProvider = 'simulated' | 'oidc';

export interface AuthSession {
  sessionId: string;
  tenantId: string;
  userId: string;
  membershipId: string;
  provider: SessionProvider;
  mfa: boolean;
  expiresAt: Date;
}

/** Keyed, so a copy of the table cannot be turned back into working cookies. Changing the key ends every session. */
export const hashSessionToken = (token: string, secret: string) => createHmac('sha256', secret).update(token).digest('hex');

export async function createAuthSession(deps: { db: Database; clock: Clock }, input: { tenantId: string; userId: string; membershipId: string; provider: SessionProvider; mfa: boolean; secret: string; correlationId?: string }): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const now = deps.clock.now();
  const expiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_MS);
  const ctx = makeCtx(deps, input.tenantId, `user:${input.userId}`, input.correlationId);
  const sessionId = await withTenant(deps.db, input.tenantId, async (tx) => {
    const [row] = await tx
      .insert(schema.authSessions)
      .values({ tenantId: input.tenantId, userId: input.userId, membershipId: input.membershipId, tokenHash: hashSessionToken(token, input.secret), provider: input.provider, mfa: input.mfa, lastSeenAt: now, idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS), expiresAt })
      .returning({ id: schema.authSessions.id });
    await audit(tx, ctx, { action: 'auth.sign_in', entityType: 'user', entityId: input.userId, summary: { provider: input.provider, mfa: input.mfa, sessionId: row?.id } });
    return row?.id as string;
  });
  return { token, sessionId, expiresAt };
}

/** Null for an unknown, revoked or expired token, so every failure reads the same to the caller. */
export async function findAuthSession(deps: { db: Database; clock: Clock }, token: string | undefined, secret: string): Promise<AuthSession | null> {
  if (!token) return null;
  const result = await deps.db.execute(sql`SELECT * FROM app_find_session(${hashSessionToken(token, secret)})`);
  const [row] = rowsOf<{ id: string; tenant_id: string; user_id: string; membership_id: string; provider: SessionProvider; mfa: boolean; last_seen_at: Date | string; idle_expires_at: Date | string; expires_at: Date | string; revoked_at: Date | string | null }>(result);
  if (!row || row.revoked_at) return null;
  const now = deps.clock.now();
  const expiresAt = new Date(row.expires_at);
  if (expiresAt <= now || new Date(row.idle_expires_at) <= now) return null;
  if (now.getTime() - new Date(row.last_seen_at).getTime() >= TOUCH_INTERVAL_MS) {
    await withTenant(deps.db, row.tenant_id, (tx) => tx.update(schema.authSessions).set({ lastSeenAt: now, idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS) }).where(eq(schema.authSessions.id, row.id)));
  }
  return { sessionId: row.id, tenantId: row.tenant_id, userId: row.user_id, membershipId: row.membership_id, provider: row.provider, mfa: row.mfa, expiresAt };
}

/** Takes effect on the next request. A session belonging to somebody else reports false and changes nothing. */
export async function revokeAuthSession(ctx: Ctx, input: { sessionId: string; userId: string; reason: string }): Promise<boolean> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const revoked = await tx
      .update(schema.authSessions)
      .set({ revokedAt: ctx.clock.now(), revokedReason: input.reason })
      .where(and(eq(schema.authSessions.id, input.sessionId), eq(schema.authSessions.userId, input.userId), isNull(schema.authSessions.revokedAt)))
      .returning({ id: schema.authSessions.id });
    if (!revoked.length) return false;
    await audit(tx, ctx, { action: 'auth.revoke', entityType: 'user', entityId: input.userId, summary: { sessionId: input.sessionId }, reason: input.reason });
    return true;
  });
}

export async function revokeUserSessions(ctx: Ctx, input: { userId: string; reason: string }): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const revoked = await tx
      .update(schema.authSessions)
      .set({ revokedAt: ctx.clock.now(), revokedReason: input.reason })
      .where(and(eq(schema.authSessions.userId, input.userId), isNull(schema.authSessions.revokedAt)))
      .returning({ id: schema.authSessions.id });
    if (revoked.length) await audit(tx, ctx, { action: 'auth.revoke_all', entityType: 'user', entityId: input.userId, summary: { sessions: revoked.length }, reason: input.reason });
    return revoked.length;
  });
}

export async function listUserSessions(ctx: Ctx, userId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .select({ id: schema.authSessions.id, provider: schema.authSessions.provider, mfa: schema.authSessions.mfa, createdAt: schema.authSessions.createdAt, lastSeenAt: schema.authSessions.lastSeenAt, expiresAt: schema.authSessions.expiresAt, revokedAt: schema.authSessions.revokedAt })
      .from(schema.authSessions)
      .where(eq(schema.authSessions.userId, userId))
      .orderBy(sql`${schema.authSessions.createdAt} DESC`)
      .limit(50),
  );
}

/** Long-expired rows only. The sign-in history stays in the audit log. */
export async function pruneAuthSessions(ctx: Ctx): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const removed = await tx.delete(schema.authSessions).where(lt(schema.authSessions.expiresAt, new Date(ctx.clock.now().getTime() - PRUNE_AFTER_MS))).returning({ id: schema.authSessions.id });
    return removed.length;
  });
}
