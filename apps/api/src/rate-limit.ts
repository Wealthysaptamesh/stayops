import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { safeErrorMessage } from '@stayops/db';
import type { Redis } from 'ioredis';

/**
 * A separate budget for each kind of request, per client and per tenant. A flood of searches cannot use up anyone's
 * sign-ins, and one visitor cannot use up another's. The tenant budget is the backstop when addresses are many.
 */
export type RateClass = 'public-read' | 'public-quote' | 'public-book' | 'public-pay' | 'public-event' | 'sign-in' | 'webhook' | 'staff';

const WINDOW_MS = 60_000;

export const RATE_POLICY: Record<RateClass, { client: number; tenant: number }> = {
  'public-read': { client: 300, tenant: 6_000 },
  'public-quote': { client: 30, tenant: 600 },
  'public-book': { client: 10, tenant: 120 },
  'public-pay': { client: 20, tenant: 240 },
  'public-event': { client: 60, tenant: 3_000 },
  'sign-in': { client: 20, tenant: 300 },
  webhook: { client: 600, tenant: 6_000 },
  staff: { client: 1_200, tenant: 12_000 },
};

export interface RateLimiter {
  /** True while the key is within its limit for the current window. */
  hit(key: string, limit: number, windowMs?: number): Promise<boolean>;
}

/** One process only. Fine for a single instance and for tests. Several instances each keep their own count. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  async hit(key: string, limit: number, windowMs = WINDOW_MS): Promise<boolean> {
    const now = Date.now();
    const entry = this.windows.get(key);
    if (!entry || entry.resetAt < now) {
      if (this.windows.size > 100_000) this.windows.clear();
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return limit >= 1;
    }
    entry.count++;
    return entry.count <= limit;
  }
}

const INCREMENT = `local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; return n`;

/** Shared between instances. If Redis fails, each instance counts for itself rather than refusing every guest. */
export class RedisRateLimiter implements RateLimiter {
  private readonly fallback = new MemoryRateLimiter();
  private warned = false;

  constructor(private readonly redis: Redis) {}

  async hit(key: string, limit: number, windowMs = WINDOW_MS): Promise<boolean> {
    try {
      const count = (await this.redis.eval(INCREMENT, 1, `rl:${key}`, String(windowMs))) as number;
      this.warned = false;
      return count <= limit;
    } catch (err) {
      if (!this.warned) console.warn(`Rate limiter fell back to memory: ${safeErrorMessage(err)}`);
      this.warned = true;
      return this.fallback.hit(key, limit, windowMs);
    }
  }
}

/** One IPv6 customer usually holds a whole /64, so counting single addresses would give them billions of budgets. */
export function normalizeAddress(address: string | undefined): string {
  const raw = (address ?? 'unknown').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] as string;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return mapped[1] as string;
  if (isIP(raw) !== 6) return raw;
  const [head = '', tail = ''] = raw.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = raw.includes('::') ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Keyed hash of the address. Limits and hold records never store the address itself. */
export const clientKeyFor = (address: string | undefined, secret: string) => createHmac('sha256', secret).update(`client:${normalizeAddress(address)}`).digest('hex').slice(0, 32);
