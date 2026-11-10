/**
 * Upstash QStash signs each call it makes with a JWT in the Upstash-Signature header: HS256 with the current or the
 * next signing key, claims `iss` = "Upstash", `sub` = the destination URL, `exp` and `nbf` in seconds, and `body` =
 * base64url SHA-256 of the raw request body. See https://upstash.com/docs/qstash/howto/signature.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Seconds of clock difference allowed between QStash and this server. QStash tokens live 5 minutes. */
const SKEW_SECONDS = 30;

const unpad = (s: string) => s.replace(/=+$/, '');
const b64url = (b: Buffer) => unpad(b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_'));
const decode = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

export function verifyQStashSignature(input: { token: string | undefined; rawBody: string; destinationUrl: string; keys: readonly string[]; nowSeconds: number }): SignatureCheck {
  const parts = input.token?.split('.');
  if (!parts || parts.length !== 3) return { ok: false, reason: 'No QStash signature' };
  const [header, payload, signature] = parts as [string, string, string];
  let head: { alg?: unknown };
  let claims: { iss?: unknown; sub?: unknown; exp?: unknown; nbf?: unknown; body?: unknown };
  try {
    head = JSON.parse(decode(header).toString('utf8'));
    claims = JSON.parse(decode(payload).toString('utf8'));
  } catch {
    return { ok: false, reason: 'The signature is not a readable token' };
  }
  if (head.alg !== 'HS256') return { ok: false, reason: 'The signature uses another algorithm' };
  const given = decode(signature);
  const signedBy = input.keys.some((key) => {
    const expected = createHmac('sha256', key).update(`${header}.${payload}`).digest();
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!signedBy) return { ok: false, reason: 'The signature does not match a QStash signing key' };
  if (claims.iss !== 'Upstash') return { ok: false, reason: 'The token has another issuer' };
  if (claims.sub !== input.destinationUrl) return { ok: false, reason: 'The token was issued for another address' };
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_SECONDS < input.nowSeconds) return { ok: false, reason: 'The token has expired' };
  if (typeof claims.nbf !== 'number' || claims.nbf - SKEW_SECONDS > input.nowSeconds) return { ok: false, reason: 'The token is not yet valid' };
  const bodyHash = b64url(createHash('sha256').update(input.rawBody).digest());
  if (typeof claims.body !== 'string' || unpad(claims.body) !== bodyHash) return { ok: false, reason: 'The body is not the one that was signed' };
  return { ok: true };
}
