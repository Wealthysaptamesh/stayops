import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Role } from '@stayops/domain';
import * as client from 'openid-client';

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Where the staff app is served, for example https://app.example.com. The callback runs through its proxy. */
  appBaseUrl: string;
  /** Roles that may not hold a session without MFA. */
  mfaRoles: Role[];
  /** amr values that prove MFA. Any one is enough. */
  mfaAmr: string[];
  /** acr values that prove MFA. Any one is enough, and they are requested at sign-in. */
  mfaAcr: string[];
  /**
   * Asks the provider to show its account chooser when this browser has no remembered account: on a new device and
   * after signing out, so a shared computer can change person. A remembered account still goes straight through.
   */
  selectAccount?: boolean;
  /** Only for a local issuer in tests. Never allowed in production. */
  allowInsecureIssuer?: boolean;
}

export interface OidcTransaction {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
}

const TRANSACTION_MS = 10 * 60_000;
export const TRANSACTION_COOKIE = 'stayops_oidc';

/**
 * Which account last signed in on this browser, sent to the provider as login_hint so it can skip its account chooser.
 * Only a hint: the provider still decides who signs in. Set after a successful sign-in and removed at sign-out.
 */
export const LOGIN_HINT_COOKIE = 'stayops_login_hint';
export const LOGIN_HINT_MS = 180 * 24 * 60 * 60_000;

/** A provider subject is a plain identifier. Anything else in the cookie is ignored rather than passed on. */
export function safeLoginHint(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.@|-]{1,255}$/.test(value) ? value : undefined;
}

/**
 * Same-site paths only, so a crafted sign-in link cannot send someone to another site afterwards. Never the sign-in
 * page either: it starts sign-in by itself, so returning there would only sign in again.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value)) return '/';
  if (/^\/sign-in(?:[/?#]|$)/.test(value)) return '/';
  return value;
}

const keyFrom = (secret: string) => createHash('sha256').update(`oidc-transaction:${secret}`).digest();

/** Encrypted and authenticated: the PKCE verifier stays secret, and a changed cookie fails to open. */
export function sealTransaction(transaction: OidcTransaction, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(transaction), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

export function openTransaction(sealed: string | undefined, secret: string, now: number): OidcTransaction | null {
  if (!sealed) return null;
  try {
    const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), iv as Buffer);
    decipher.setAuthTag(tag as Buffer);
    const transaction = JSON.parse(Buffer.concat([decipher.update(body as Buffer), decipher.final()]).toString('utf8')) as OidcTransaction;
    return transaction.expiresAt > now ? transaction : null;
  } catch {
    return null;
  }
}

/** What a verified sign-in proved. The subject is prefixed with the issuer, so it can never match a demo account. */
export interface VerifiedLogin {
  subject: string;
  /** The provider's own subject, without the issuer prefix. It becomes the login hint. */
  providerSubject: string;
  mfa: boolean;
}

export function mfaProven(claims: Record<string, unknown>, settings: Pick<OidcSettings, 'mfaAmr' | 'mfaAcr'>): boolean {
  const amr = Array.isArray(claims.amr) ? claims.amr : [];
  return amr.some((value) => settings.mfaAmr.includes(String(value))) || (typeof claims.acr === 'string' && settings.mfaAcr.includes(claims.acr));
}

export const externalSubject = (issuer: string, sub: string) => `oidc|${issuer}|${sub}`;

export class OidcService {
  private configuration?: Promise<client.Configuration>;

  constructor(private readonly settings: OidcSettings, private readonly secret: string) {}

  get redirectUri(): string {
    return `${this.settings.appBaseUrl}/api/auth/oidc/callback`;
  }

  private config(): Promise<client.Configuration> {
    this.configuration ??= client
      // The library trusts TLS to the token endpoint unless told otherwise. Checking the signature as well costs little.
      .discovery(new URL(this.settings.issuer), this.settings.clientId, this.settings.clientSecret, undefined, { execute: [client.enableNonRepudiationChecks, ...(this.settings.allowInsecureIssuer ? [client.allowInsecureRequests] : [])] })
      .then((config) => {
        // Discovery forgives a trailing slash, but the issuer is part of every linked subject. A near miss would refuse
        // everyone as not linked, so it stops here with a message that says why.
        const reported = config.serverMetadata().issuer;
        if (reported !== this.settings.issuer) throw new Error(`OIDC_ISSUER must be exactly ${reported}, as the provider reports it`);
        return config;
      })
      .catch((err: unknown) => {
        // Try discovery again on the next sign-in rather than failing until a restart.
        this.configuration = undefined;
        throw err;
      });
    return this.configuration;
  }

  async begin(returnTo: unknown, now: number, loginHint?: string): Promise<{ url: string; sealed: string }> {
    const config = await this.config();
    const transaction: OidcTransaction = { state: client.randomState(), nonce: client.randomNonce(), verifier: client.randomPKCECodeVerifier(), returnTo: safeReturnPath(returnTo), expiresAt: now + TRANSACTION_MS };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: 'openid email profile',
      state: transaction.state,
      nonce: transaction.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(transaction.verifier),
      code_challenge_method: 'S256',
      ...(this.settings.mfaAcr.length ? { acr_values: this.settings.mfaAcr.join(' ') } : {}),
      ...(loginHint ? { login_hint: loginHint } : this.settings.selectAccount ? { prompt: 'select_account' } : {}),
    });
    return { url: url.href, sealed: sealTransaction(transaction, this.secret) };
  }

  /** Checks state, PKCE, nonce, issuer, audience, expiry and signature. Any failure throws. */
  async finish(query: string, transaction: OidcTransaction): Promise<VerifiedLogin> {
    const config = await this.config();
    const tokens = await client.authorizationCodeGrant(config, new URL(`${this.redirectUri}?${query}`), { pkceCodeVerifier: transaction.verifier, expectedState: transaction.state, expectedNonce: transaction.nonce, idTokenExpected: true });
    const claims = tokens.claims();
    if (!claims?.sub) throw new Error('The identity provider returned no subject');
    return { subject: externalSubject(this.settings.issuer, claims.sub), providerSubject: claims.sub, mfa: mfaProven(claims, this.settings) };
  }

  /** Where to send the browser so the provider's own session ends too, when the provider supports it. */
  async logoutUrl(): Promise<string | null> {
    const config = await this.config();
    if (!config.serverMetadata().end_session_endpoint) return null;
    return client.buildEndSessionUrl(config, { post_logout_redirect_uri: `${this.settings.appBaseUrl}/sign-in?signed_out=1`, client_id: this.settings.clientId }).href;
  }
}
