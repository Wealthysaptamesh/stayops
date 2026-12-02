import { ROLES, type Role } from '@stayops/domain';
import { assertUsableConnectionUrl, assertUsableSecret, poolSizeFrom } from '@stayops/services';
import { assertSafeBinding } from './app';
import type { OidcSettings } from './oidc';

export interface ApiEnvironment {
  databaseUrl: string;
  /** Connections this process may hold. `DATABASE_POOL_MAX`, default 20. */
  databasePoolMax: number;
  redisUrl?: string;
  host: string;
  port: number;
  production: boolean;
  https: boolean;
  sessionSecret: string;
  identityProvider: string;
  paymentProvider: 'simulator' | 'none';
  simulatorPaymentSecret: string;
  allowedOrigins: string[];
  trustedProxies: string[];
  rateLimitScale: number;
  holdLimits: { perClient: number; shareOfRooms: number };
  oidc?: OidcSettings;
  /** Background work run by a signed scheduler (Upstash QStash). Off unless QSTASH_CURRENT_SIGNING_KEY is set. */
  scheduledPass?: { signingKeys: string[]; destinationUrl: string };
  /** Bookings posted by Aiosell, the channel manager. Off unless AIOSELL_WEBHOOK_SECRET is set. */
  aiosell?: { webhookSecret: string };
}

/**
 * QStash signs each call with the current or the next signing key. It calls the staff app, which forwards to this
 * protected API, so the address its signature names is APP_BASE_URL/api/internal/cycle unless set otherwise.
 */
function scheduledPassSettings(env: NodeJS.ProcessEnv, production: boolean): ApiEnvironment['scheduledPass'] {
  const current = env.QSTASH_CURRENT_SIGNING_KEY?.trim();
  const next = env.QSTASH_NEXT_SIGNING_KEY?.trim();
  if (!current) {
    if (next) throw new Error('QSTASH_NEXT_SIGNING_KEY is set without QSTASH_CURRENT_SIGNING_KEY');
    return undefined;
  }
  const destinationUrl = env.QSTASH_DESTINATION_URL ?? `${(env.APP_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/api/internal/cycle`;
  if (production && !destinationUrl.startsWith('https://')) throw new Error('QSTASH_DESTINATION_URL must use https in production');
  return { signingKeys: next ? [current, next] : [current], destinationUrl };
}

const list = (value: string | undefined) => (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);

function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

function oidcSettings(env: NodeJS.ProcessEnv, production: boolean): OidcSettings {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret, APP_BASE_URL: appBaseUrl } = env;
  if (!issuer || !clientId || !clientSecret || !appBaseUrl) throw new Error('IDENTITY_PROVIDER=oidc needs OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and APP_BASE_URL');
  const issuerIsHttps = issuer.startsWith('https://');
  if (!issuerIsHttps && (production || !isLoopbackUrl(issuer))) throw new Error('OIDC_ISSUER must use https. Only a local test issuer may use http, and never in production');
  if (production && !appBaseUrl.startsWith('https://')) throw new Error('APP_BASE_URL must use https in production');
  // `none` says no role needs MFA proof, for a provider whose tokens never carry it. Vercel will not store an empty value.
  // See docs/decisions/0010-google-sign-in.md.
  const named = env.OIDC_MFA_ROLES === undefined ? ['owner', 'manager', 'accountant'] : list(env.OIDC_MFA_ROLES);
  if (named.includes('none') && named.length > 1) throw new Error('OIDC_MFA_ROLES=none cannot be combined with roles');
  const mfaRoles = (named.includes('none') ? [] : named) as Role[];
  const unknown = mfaRoles.filter((r) => !ROLES.includes(r));
  if (unknown.length) throw new Error(`OIDC_MFA_ROLES names unknown roles: ${unknown.join(', ')}`);
  const mfaAcr = list(env.OIDC_MFA_ACR);
  const mfaAmr = env.OIDC_MFA_AMR === undefined ? ['mfa'] : list(env.OIDC_MFA_AMR);
  if (mfaRoles.length && !mfaAcr.length && !mfaAmr.length) throw new Error('OIDC_MFA_ROLES needs OIDC_MFA_AMR or OIDC_MFA_ACR, or nobody in those roles could sign in');
  const selectAccount = env.OIDC_SELECT_ACCOUNT?.trim() || 'false';
  if (selectAccount !== 'true' && selectAccount !== 'false') throw new Error('OIDC_SELECT_ACCOUNT must be true or false');
  return { issuer, clientId, clientSecret, appBaseUrl: appBaseUrl.replace(/\/$/, ''), mfaRoles, mfaAmr, mfaAcr, selectAccount: selectAccount === 'true', allowInsecureIssuer: !issuerIsHttps };
}

/**
 * Everything the API takes from its environment, checked before anything connects. In production these come from a
 * secret manager through the environment. Nothing reads .env there. See docs/SECRETS.md.
 */
export function loadApiEnvironment(env: NodeJS.ProcessEnv): ApiEnvironment {
  const production = env.NODE_ENV === 'production';
  const host = env.API_HOST ?? '127.0.0.1';
  const identityProvider = env.IDENTITY_PROVIDER;
  // No default: a server that was never told how to identify people must not pick the account picker for itself.
  if (!identityProvider) throw new Error('IDENTITY_PROVIDER is required: oidc, or simulated for local development');
  const paymentProvider = env.PAYMENT_PROVIDER ?? (production ? 'none' : 'simulator');
  if (paymentProvider !== 'simulator' && paymentProvider !== 'none') throw new Error(`PAYMENT_PROVIDER "${paymentProvider}" has no adapter`);
  assertSafeBinding(host, identityProvider, paymentProvider);

  const trustedProxies = list(env.TRUSTED_PROXIES);
  if (production && !trustedProxies.length) throw new Error('TRUSTED_PROXIES is required in production. Name the addresses of the web tier');
  if (production && !env.REDIS_URL) throw new Error('REDIS_URL is required in production, so rate limits hold across instances');
  const allowedOrigins = list(env.MANAGER_WEB_URL ?? 'http://localhost:3000');
  if (production && allowedOrigins.some((o) => !o.startsWith('https://'))) throw new Error('MANAGER_WEB_URL must use https in production');
  const rateLimitScale = Number(env.RATE_LIMIT_SCALE ?? 1);
  if (!(rateLimitScale > 0)) throw new Error('RATE_LIMIT_SCALE must be a positive number');
  if (production && rateLimitScale !== 1) throw new Error('RATE_LIMIT_SCALE is for test runs and must not be set in production');

  return {
    databaseUrl: assertUsableConnectionUrl('DATABASE_URL', env.DATABASE_URL),
    databasePoolMax: poolSizeFrom(env.DATABASE_POOL_MAX, 20),
    redisUrl: env.REDIS_URL ? assertUsableConnectionUrl('REDIS_URL', env.REDIS_URL) : undefined,
    host,
    // A container platform names the port it routes to in PORT. API_PORT, set locally, takes precedence.
    port: Number(env.API_PORT ?? env.PORT ?? 4000),
    production,
    https: production,
    sessionSecret: assertUsableSecret('SESSION_SECRET', env.SESSION_SECRET),
    identityProvider,
    paymentProvider,
    simulatorPaymentSecret: paymentProvider === 'simulator' ? assertUsableSecret('SIMULATOR_PAYMENT_SECRET', env.SIMULATOR_PAYMENT_SECRET) : '',
    allowedOrigins,
    trustedProxies: trustedProxies.length ? trustedProxies : ['loopback'],
    rateLimitScale,
    holdLimits: { perClient: Math.ceil(3 * rateLimitScale), shareOfRooms: Math.min(1, 0.5 * rateLimitScale) },
    oidc: identityProvider === 'oidc' ? oidcSettings(env, production) : undefined,
    scheduledPass: scheduledPassSettings(env, production),
    aiosell: env.AIOSELL_WEBHOOK_SECRET ? { webhookSecret: assertUsableSecret('AIOSELL_WEBHOOK_SECRET', env.AIOSELL_WEBHOOK_SECRET) } : undefined,
  };
}
