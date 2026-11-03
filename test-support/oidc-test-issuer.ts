import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

/**
 * LOCAL TEST ISSUER. NOT AN IDENTITY PROVIDER. It signs in whoever the test tells it to, with no password, so that the
 * OIDC code can be exercised without an account at a real provider. Passing against this is not certification of any
 * real provider. It listens on loopback only and is never part of a running application.
 */
export interface NextLogin {
  sub: string;
  amr?: string[];
  acr?: string;
  /** Faults a real attacker or a broken provider could produce. */
  wrongNonce?: boolean;
  wrongAudience?: boolean;
  wrongIssuer?: boolean;
  expired?: boolean;
  signedByOtherKey?: boolean;
  noState?: boolean;
}

interface PendingCode extends NextLogin {
  nonce: string;
  challenge: string;
  redirectUri: string;
}

export interface OidcTestIssuer {
  issuer: string;
  clientId: string;
  clientSecret: string;
  next: NextLogin;
  /** Query string the provider sent the browser back with, after following its authorization URL. */
  authorize(url: string): Promise<{ location: string; query: string }>;
  codesRedeemed: number;
  close(): Promise<void>;
}

const base64url = (input: Buffer) => input.toString('base64url');

export async function startOidcTestIssuer(options: { port?: number; endSession?: boolean } = {}): Promise<OidcTestIssuer> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', use: 'sig', alg: 'RS256' };
  const clientId = 'stayops-local-test-client';
  const clientSecret = base64url(randomBytes(32));
  const codes = new Map<string, PendingCode>();
  let issuer = '';
  const state: OidcTestIssuer = {
    get issuer() {
      return issuer;
    },
    clientId,
    clientSecret,
    next: { sub: 'test-subject' },
    codesRedeemed: 0,
    async authorize(url) {
      const res = await fetch(url, { redirect: 'manual' });
      const location = res.headers.get('location');
      if (!location) throw new Error(`The test issuer did not redirect: ${res.status}`);
      return { location, query: new URL(location).search.slice(1) };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const sign = async (login: PendingCode, signer: CryptoKey) =>
    new SignJWT({ nonce: login.wrongNonce ? 'not-the-nonce' : login.nonce, ...(login.amr ? { amr: login.amr } : {}), ...(login.acr ? { acr: login.acr } : {}) })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(login.wrongIssuer ? 'https://other-issuer.invalid' : issuer)
      .setAudience(login.wrongAudience ? 'another-client' : clientId)
      .setSubject(login.sub)
      .setIssuedAt()
      .setExpirationTime(login.expired ? Math.floor(Date.now() / 1000) - 3600 : '5m')
      .sign(signer);

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer || 'http://127.0.0.1');
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          ...(options.endSession === false ? {} : { end_session_endpoint: `${issuer}/logout` }),
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        });
      }
      if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
      if (url.pathname === '/logout') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('LOCAL TEST ISSUER: signed out');
      }
      if (url.pathname === '/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const code = base64url(randomBytes(24));
        codes.set(code, { ...state.next, nonce: url.searchParams.get('nonce') ?? '', challenge: url.searchParams.get('code_challenge') ?? '', redirectUri });
        const back = new URL(redirectUri);
        back.searchParams.set('code', code);
        back.searchParams.set('iss', issuer);
        if (!state.next.noState) back.searchParams.set('state', url.searchParams.get('state') ?? '');
        res.writeHead(302, { Location: back.href });
        return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        const basic = req.headers.authorization?.startsWith('Basic ') ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString() : '';
        const suppliedSecret = form.get('client_secret') ?? decodeURIComponent(basic.split(':')[1] ?? '');
        if (suppliedSecret !== clientSecret) return json(401, { error: 'invalid_client' });
        const pending = codes.get(form.get('code') ?? '');
        if (!pending) return json(400, { error: 'invalid_grant', error_description: 'unknown or used code' });
        codes.delete(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (base64url(createHash('sha256').update(verifier).digest()) !== pending.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
        if (form.get('redirect_uri') !== pending.redirectUri) return json(400, { error: 'invalid_grant', error_description: 'redirect' });
        state.codesRedeemed++;
        return json(200, { access_token: base64url(randomBytes(16)), token_type: 'Bearer', expires_in: 300, id_token: await sign(pending, pending.signedByOtherKey ? other.privateKey : privateKey) });
      }
      return json(404, { error: 'not_found' });
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
