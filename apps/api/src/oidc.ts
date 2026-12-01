import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Role } from '@stayops/domain';
import * as client from 'openid-client';
import { clerkSecondFactorOn, type ClerkMfaSettings } from './clerk-mfa';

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
  /** Only for a local issuer in tests. Never allowed in production. */
  allowInsecureIssuer?: boolean;
  /** Set when the provider is Clerk, whose tokens never prove MFA: Clerk's Backend API is asked instead. */
  clerk?: ClerkMfaSettings;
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

/** Same-site paths only, so a crafted sign-in link cannot send someone to another site afterwards. */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value)) return '/';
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
  mfa: boolean;
  /**
   * Asks the provider whether this person signs in with a second factor, for a provider whose tokens never say.
   * Called only when the person's role needs MFA, so an outage there cannot stop roles that do not.
   */
  lookUpMfa?: () => Promise<boolean>;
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
      .catch((err: unknown) => {
        // Try discovery again on the next sign-in rather than failing until a restart.
        this.configuration = undefined;
        throw err;
      });
    return this.configuration;
  }

  async begin(returnTo: unknown, now: number): Promise<{ url: string; sealed: string }> {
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
    });
    return { url: url.href, sealed: sealTransaction(transaction, this.secret) };
  }

  /** Checks state, PKCE, nonce, issuer, audience, expiry and signature. Any failure throws. */
  async finish(query: string, transaction: OidcTransaction): Promise<VerifiedLogin> {
    const config = await this.config();
    const tokens = await client.authorizationCodeGrant(config, new URL(`${this.redirectUri}?${query}`), { pkceCodeVerifier: transaction.verifier, expectedState: transaction.state, expectedNonce: transaction.nonce, idTokenExpected: true });
    const claims = tokens.claims();
    if (!claims?.sub) throw new Error('The identity provider returned no subject');
    const { sub } = claims;
    const clerk = this.settings.clerk;
    return {
      subject: externalSubject(this.settings.issuer, sub),
      mfa: mfaProven(claims, this.settings),
      ...(clerk ? { lookUpMfa: () => clerkSecondFactorOn(clerk, sub) } : {}),
    };
  }

  /** Where to send the browser so the provider's own session ends too, when the provider supports it. */
  async logoutUrl(): Promise<string | null> {
    const config = await this.config();
    if (!config.serverMetadata().end_session_endpoint) return null;
    return client.buildEndSessionUrl(config, { post_logout_redirect_uri: `${this.settings.appBaseUrl}/sign-in`, client_id: this.settings.clientId }).href;
  }
}
