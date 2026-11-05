import { createHash } from 'node:crypto';

/**
 * SHA-256 of values that were published in this repository and must never run again: the owner and app database
 * passwords, the session secret and the simulator secret from the first template. Hashes only, so this list does not
 * put them back into the tree. See docs/SECRETS.md.
 */
export const RETIRED_SECRET_HASHES: readonly string[] = [
  '5e17bf610e42c74ccb69b1038a3319e7ec62e4444bce46ed7885c347ee9e2d70',
  '8cd14b4bf4db804c632d7633976e940d84ce233b3f8e33cb3867c9c80416c3ef',
  '51f511a1bb92fa972d371a5d967f09694d42aa2ad492608e0510171471121eb5',
  'ea418bff8b42a4208ce762d79bd7755afef5d9adfe6b819df77526369a777040',
];

const PLACEHOLDER = /replace|change-?me|changeme|example|dev-only|placeholder|password|secret/i;
const MIN_SECRET_LENGTH = 32;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Refuses a missing, short, placeholder or published secret. The message names the setting and never the value. */
export function assertUsableSecret(name: string, value: string | undefined, retired: readonly string[] = RETIRED_SECRET_HASHES): string {
  if (!value) throw new Error(`${name} is required`);
  if (retired.includes(sha256(value))) throw new Error(`${name} has a published value that was retired. Run npm run secrets:rotate, or set it from the secret manager`);
  if (PLACEHOLDER.test(value)) throw new Error(`${name} still holds a template value. Run npm run secrets:init, or set it from the secret manager`);
  if (value.length < MIN_SECRET_LENGTH) throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
  return value;
}

/**
 * Connection options for ioredis and BullMQ. A `rediss://` address connects over TLS with the certificate checked, as a
 * hosted Redis requires. The user name is kept, for providers that use Redis ACL users.
 */
export function redisConnectionFrom(url: string): { host: string; port: number; username?: string; password?: string; tls?: Record<string, never> } {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

/** How many database connections one process may hold. A free hosted database allows few, so a deployment can lower it. */
export function poolSizeFrom(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const size = Number(value);
  if (!Number.isInteger(size) || size < 1 || size > 100) throw new Error('DATABASE_POOL_MAX must be a whole number from 1 to 100');
  return size;
}

/** The same rules for the password inside a connection URL. A URL that cannot be parsed is refused without being echoed. */
export function assertUsableConnectionUrl(name: string, value: string | undefined, retired: readonly string[] = RETIRED_SECRET_HASHES): string {
  if (!value) throw new Error(`${name} is required`);
  let password: string;
  try {
    password = decodeURIComponent(new URL(value).password);
  } catch {
    throw new Error(`${name} is not a valid connection URL`);
  }
  assertUsableSecret(`The password in ${name}`, password, retired);
  return value;
}
