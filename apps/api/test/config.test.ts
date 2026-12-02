import { describe, expect, it } from 'vitest';
import { loadApiEnvironment } from '../src/config';

const strong = (seed: string) => `${seed}${'9f3a7c1e5b2d8046'.repeat(4)}`.slice(0, 64);

const development = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  DATABASE_URL: `postgres://stayops_app:${strong('a')}@localhost:54329/stayops`,
  REDIS_URL: `redis://:${strong('b')}@localhost:63790`,
  SESSION_SECRET: strong('c'),
  SIMULATOR_PAYMENT_SECRET: strong('d'),
  IDENTITY_PROVIDER: 'simulated',
  ...over,
});

const production = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  API_HOST: '0.0.0.0',
  DATABASE_URL: `postgres://stayops_app:${strong('a')}@db.internal:5432/stayops`,
  REDIS_URL: `redis://:${strong('b')}@redis.internal:6379`,
  SESSION_SECRET: strong('c'),
  IDENTITY_PROVIDER: 'oidc',
  OIDC_ISSUER: 'https://id.example.com',
  OIDC_CLIENT_ID: 'stayops',
  OIDC_CLIENT_SECRET: strong('e'),
  APP_BASE_URL: 'https://app.example.com',
  MANAGER_WEB_URL: 'https://app.example.com',
  TRUSTED_PROXIES: '10.0.0.0/8',
  ...over,
});

describe('local development', () => {
  it('starts with generated secrets', () => {
    const env = loadApiEnvironment(development());
    expect(env.host).toBe('127.0.0.1');
    expect(env.paymentProvider).toBe('simulator');
    expect(env.https).toBe(false);
    expect(env.trustedProxies).toEqual(['loopback']);
  });

  it.each(['SESSION_SECRET', 'SIMULATOR_PAYMENT_SECRET'])('refuses the template value of %s', (name) => {
    expect(() => loadApiEnvironment(development({ [name]: 'REPLACE_ME' }))).toThrow(new RegExp(name));
  });

  it('refuses the template database password', () => {
    expect(() => loadApiEnvironment(development({ DATABASE_URL: 'postgres://stayops_app:REPLACE_ME@localhost:54329/stayops' }))).toThrow(/DATABASE_URL/);
  });

  it('will not choose an identity provider by itself', () => {
    expect(() => loadApiEnvironment(development({ IDENTITY_PROVIDER: undefined }))).toThrow(/IDENTITY_PROVIDER is required/);
  });

  it('keeps simulated identity and the simulator on this machine, without NODE_ENV', () => {
    expect(() => loadApiEnvironment(development({ API_HOST: '0.0.0.0' }))).toThrow(/simulated identity/);
    expect(() => loadApiEnvironment(development({ API_HOST: '0.0.0.0', IDENTITY_PROVIDER: 'oidc', OIDC_ISSUER: 'https://id.example.com', OIDC_CLIENT_ID: 'x', OIDC_CLIENT_SECRET: 'y', APP_BASE_URL: 'https://a.example.com' }))).toThrow(/payment simulator/);
  });
});

describe('production', () => {
  it('starts with everything provided, simulators off and HTTPS on', () => {
    const env = loadApiEnvironment(production());
    expect(env.production).toBe(true);
    expect(env.https).toBe(true);
    expect(env.paymentProvider).toBe('none');
    expect(env.simulatorPaymentSecret).toBe('');
    expect(env.oidc?.allowInsecureIssuer).toBe(false);
    expect(env.oidc?.mfaRoles).toEqual(['owner', 'manager', 'accountant']);
  });

  it.each([
    ['simulated identity', { IDENTITY_PROVIDER: 'simulated' }, /simulated identity/],
    ['the payment simulator', { PAYMENT_PROVIDER: 'simulator' }, /payment simulator/],
    ['a plain http provider', { OIDC_ISSUER: 'http://id.example.com' }, /must use https/],
    ['a local http provider', { OIDC_ISSUER: 'http://localhost:9000' }, /must use https/],
    ['a plain http app address', { APP_BASE_URL: 'http://app.example.com' }, /must use https/],
    ['a plain http browser origin', { MANAGER_WEB_URL: 'http://app.example.com' }, /must use https/],
    ['no trusted proxies', { TRUSTED_PROXIES: undefined }, /TRUSTED_PROXIES is required/],
    ['no shared rate limit store', { REDIS_URL: undefined }, /REDIS_URL is required/],
    ['a scaled rate limit', { RATE_LIMIT_SCALE: '100' }, /RATE_LIMIT_SCALE/],
    ['the template session secret', { SESSION_SECRET: 'REPLACE_ME' }, /SESSION_SECRET/],
    ['no client secret', { OIDC_CLIENT_SECRET: undefined }, /OIDC_CLIENT_SECRET/],
    ['an unknown MFA role', { OIDC_MFA_ROLES: 'owner,king' }, /unknown roles: king/],
    ['MFA roles with no way to prove MFA', { OIDC_MFA_AMR: '', OIDC_MFA_ACR: '' }, /OIDC_MFA_AMR/],
    ['an unknown identity provider', { IDENTITY_PROVIDER: 'clerk', API_HOST: '127.0.0.1' }, null],
  ])('deals with %s', (_label, over, message) => {
    if (message) expect(() => loadApiEnvironment(production(over as Record<string, string | undefined>))).toThrow(message);
    else expect(loadApiEnvironment(production(over as Record<string, string | undefined>)).identityProvider).toBe('clerk');
  });

  it('listens on the port the platform names when API_PORT is unset', () => {
    expect(loadApiEnvironment(production({ PORT: '8080' })).port).toBe(8080);
    expect(loadApiEnvironment(production({ PORT: '8080', API_PORT: '4000' })).port).toBe(4000);
  });

  it('OIDC_MFA_ROLES=none lets every role sign in without MFA proof', () => {
    expect(loadApiEnvironment(production({ OIDC_MFA_ROLES: 'none' })).oidc?.mfaRoles).toEqual([]);
    expect(() => loadApiEnvironment(production({ OIDC_MFA_ROLES: 'none,owner' }))).toThrow('OIDC_MFA_ROLES=none cannot be combined with roles');
  });

  it('lets the provider show its account chooser only when OIDC_SELECT_ACCOUNT=true', () => {
    expect(loadApiEnvironment(production()).oidc?.selectAccount).toBe(false);
    expect(loadApiEnvironment(production({ OIDC_SELECT_ACCOUNT: 'true' })).oidc?.selectAccount).toBe(true);
    expect(() => loadApiEnvironment(production({ OIDC_SELECT_ACCOUNT: 'yes' }))).toThrow('OIDC_SELECT_ACCOUNT must be true or false');
  });

  it('takes the database pool size from DATABASE_POOL_MAX', () => {
    expect(loadApiEnvironment(production()).databasePoolMax).toBe(20);
    expect(loadApiEnvironment(production({ DATABASE_POOL_MAX: '3' })).databasePoolMax).toBe(3);
    expect(() => loadApiEnvironment(production({ DATABASE_POOL_MAX: '0' }))).toThrow(/DATABASE_POOL_MAX/);
  });

  it('error messages never contain a secret', () => {
    const secret = strong('z');
    for (const over of [{ SESSION_SECRET: `REPLACE_${secret}` }, { DATABASE_URL: `postgres://u:REPLACE_${secret}@h/d` }]) {
      try {
        loadApiEnvironment(production(over));
        expect.unreachable();
      } catch (err) {
        expect((err as Error).message).not.toContain(secret);
      }
    }
  });
});

describe('the background-work scheduler', () => {
  it('is off unless a QStash signing key is set', () => {
    expect(loadApiEnvironment(production()).scheduledPass).toBeUndefined();
  });

  it('takes the current and next signing keys, and is called at the staff app address', () => {
    const env = loadApiEnvironment(production({ QSTASH_CURRENT_SIGNING_KEY: 'sig_current', QSTASH_NEXT_SIGNING_KEY: 'sig_next' }));
    expect(env.scheduledPass).toEqual({ signingKeys: ['sig_current', 'sig_next'], destinationUrl: 'https://app.example.com/api/internal/cycle' });
  });

  it('accepts another address, which must use https in production', () => {
    expect(loadApiEnvironment(production({ QSTASH_CURRENT_SIGNING_KEY: 'sig_current', QSTASH_DESTINATION_URL: 'https://jobs.example.com/api/internal/cycle' })).scheduledPass?.destinationUrl).toBe('https://jobs.example.com/api/internal/cycle');
    expect(() => loadApiEnvironment(production({ QSTASH_CURRENT_SIGNING_KEY: 'sig_current', QSTASH_DESTINATION_URL: 'http://jobs.example.com/x' }))).toThrow(/https/);
  });

  it('refuses a next key without a current one', () => {
    expect(() => loadApiEnvironment(production({ QSTASH_NEXT_SIGNING_KEY: 'sig_next' }))).toThrow(/QSTASH_CURRENT_SIGNING_KEY/);
  });
});

describe('the Aiosell booking address', () => {
  it('is off unless its shared secret is set, and takes a strong one', () => {
    expect(loadApiEnvironment(production()).aiosell).toBeUndefined();
    expect(loadApiEnvironment(production({ AIOSELL_WEBHOOK_SECRET: strong('aiosell') })).aiosell).toEqual({ webhookSecret: strong('aiosell') });
  });

  it('refuses a placeholder or weak secret', () => {
    expect(() => loadApiEnvironment(production({ AIOSELL_WEBHOOK_SECRET: 'REPLACE_ME' }))).toThrow(/AIOSELL_WEBHOOK_SECRET/);
    expect(() => loadApiEnvironment(production({ AIOSELL_WEBHOOK_SECRET: 'short' }))).toThrow(/AIOSELL_WEBHOOK_SECRET/);
  });
});
