import { ChannexChannelAdapter, ChannexClient, ChannexRateLimiter, SimulatedChannelAdapter, type ChannelAdapter } from '@stayops/adapters';
import { connect, safeErrorLog } from '@stayops/db';
import { FixedClock, systemClock } from '@stayops/domain';
import { assertUsableConnectionUrl, poolSizeFrom, redisConnectionFrom, type ChannelConnection } from '@stayops/services';
import { Queue, Worker } from 'bullmq';
import { runCycle } from './cycle';

const { db } = await connect(assertUsableConnectionUrl('DATABASE_URL', process.env.DATABASE_URL), poolSizeFrom(process.env.DATABASE_POOL_MAX, 5));
const clock = process.env.STAYOPS_FIXED_NOW ? new FixedClock(new Date(process.env.STAYOPS_FIXED_NOW)) : systemClock;
const connection = { ...redisConnectionFrom(assertUsableConnectionUrl('REDIS_URL', process.env.REDIS_URL)), maxRetriesPerRequest: null };

const simulator = new SimulatedChannelAdapter();

/**
 * Channex, when configured. CHANNEX_BASE_URL is https://staging.channex.io/api/v1 for testing and
 * https://app.channex.io/api/v1 only after Channex certification and the owner's authorization to publish live.
 * The key is the StayOps platform key from the secret manager; hotels' own OTA logins stay with Channex.
 */
const channexUrl = process.env.CHANNEX_BASE_URL;
const channexKey = process.env.CHANNEX_API_KEY;
if (channexUrl && !/^https:\/\/(staging|app)\.channex\.io\/api\/v1\/?$/.test(channexUrl)) throw new Error('CHANNEX_BASE_URL must be https://staging.channex.io/api/v1 or https://app.channex.io/api/v1');
const channex = channexUrl && channexKey ? new ChannexClient({ baseUrl: channexUrl, apiKey: channexKey }) : null;
// One limiter for the process, so Channex's per-property allowance holds across cycles.
const channexLimiter = new ChannexRateLimiter();

/** A connection for a provider that is not installed fails visibly rather than silently publishing nowhere. */
function adapterFor(c: ChannelConnection): ChannelAdapter {
  if (c.provider === simulator.provider) return simulator;
  if (c.provider === 'channex') {
    if (!channex) throw new Error('Channex is not configured: set CHANNEX_BASE_URL and CHANNEX_API_KEY');
    if (!c.externalRef) throw new Error(`Connection ${c.id} has no Channex property ID`);
    return new ChannexChannelAdapter(channex, c.externalRef, channexLimiter);
  }
  throw new Error(`No adapter is installed for provider "${c.provider}"`);
}

const QUEUE = 'stayops-cycle';
const queue = new Queue(QUEUE, { connection });
await queue.upsertJobScheduler('cycle', { every: 3_000 }, { name: 'cycle', opts: { removeOnComplete: 50, removeOnFail: 200 } });

const worker = new Worker(
  QUEUE,
  async () => {
    const summary = await runCycle({ db, clock, adapterFor });
    for (const error of summary.errors) console.error(`Worker: ${error}`);
    return summary;
  },
  { connection, concurrency: 1 },
);
worker.on('failed', (_job, err) => console.error(`Worker cycle failed: ${safeErrorLog(err)}`));
console.log(`StayOps worker running. Channel providers: simulator${channex ? `, Channex at ${new URL(channexUrl as string).host}` : ''}.`);
