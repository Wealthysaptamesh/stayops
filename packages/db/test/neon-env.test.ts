import { describe, expect, it } from 'vitest';
import { appEnvFromNeon, mergeEnvText } from '../src/neon-env';

/** Neon hands out its owner role twice, pooled and direct. StayOps runs as stayops_app and migrates as the owner. */
const ownerPassword = 'npg_ownerOwner16';
const appPassword = 'a'.repeat(16) + '9f3a7c1e5b2d80469f3a7c1e5b2d8046';
const neon = {
  DATABASE_URL: `postgresql://neondb_owner:${ownerPassword}@ep-quiet-sky-a1b2c3d4-pooler.ap-southeast-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require`,
  DATABASE_URL_UNPOOLED: `postgresql://neondb_owner:${ownerPassword}@ep-quiet-sky-a1b2c3d4.ap-southeast-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require`,
};

describe('Neon settings in the app\'s terms', () => {
  it('migrates through the direct address as the owner', () => {
    const admin = new URL(appEnvFromNeon(neon, appPassword).DATABASE_ADMIN_URL);
    expect(admin.hostname).toBe('ep-quiet-sky-a1b2c3d4.ap-southeast-1.aws.neon.tech');
    expect(admin.username).toBe('neondb_owner');
    expect(admin.searchParams.get('sslmode')).toBe('verify-full');
  });

  it('runs as stayops_app through the pooled address, with no trace of the owner', () => {
    const env = appEnvFromNeon(neon, appPassword);
    const runtime = new URL(env.DATABASE_URL);
    expect(runtime.hostname).toBe('ep-quiet-sky-a1b2c3d4-pooler.ap-southeast-1.aws.neon.tech');
    expect(runtime.username).toBe('stayops_app');
    expect(decodeURIComponent(runtime.password)).toBe(appPassword);
    expect(runtime.pathname).toBe('/neondb');
    expect(runtime.searchParams.get('sslmode')).toBe('verify-full');
    expect(runtime.searchParams.get('channel_binding')).toBe('require');
    expect(env.DATABASE_URL).not.toContain(ownerPassword);
    expect(env.DATABASE_URL).not.toContain('neondb_owner');
    expect(env.STAYOPS_APP_DB_PASSWORD).toBe(appPassword);
  });

  it('refuses a missing Neon address or a short runtime password, without echoing either', () => {
    expect(() => appEnvFromNeon({ DATABASE_URL: neon.DATABASE_URL }, appPassword)).toThrow(/DATABASE_URL_UNPOOLED/);
    expect(() => appEnvFromNeon({ DATABASE_URL_UNPOOLED: neon.DATABASE_URL_UNPOOLED }, appPassword)).toThrow(/DATABASE_URL/);
    try {
      appEnvFromNeon(neon, 'short');
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/at least 32/);
      expect((err as Error).message).not.toContain(ownerPassword);
    }
  });
});

describe('updating an env file', () => {
  it('replaces only the keys it manages and keeps every other line', () => {
    const before = '# beta\nSESSION_SECRET=keep-me\nDATABASE_URL=old\n';
    expect(mergeEnvText(before, { DATABASE_URL: 'new', DATABASE_ADMIN_URL: 'admin' })).toBe('# beta\nSESSION_SECRET=keep-me\nDATABASE_URL=new\nDATABASE_ADMIN_URL=admin\n');
  });
});
