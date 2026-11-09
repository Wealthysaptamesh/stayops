import { SimulatedChannelAdapter, type ChannelAdapter } from '@stayops/adapters';
import { connect, safeErrorLog } from '@stayops/db';
import { FixedClock, systemClock } from '@stayops/domain';
import { assertUsableConnectionUrl, poolSizeFrom, redisConnectionFrom } from '@stayops/services';
import { Queue, Worker } from 'bullmq';
import { runCycle } from './cycle';

const { db } = await connect(assertUsableConnectionUrl('DATABASE_URL', process.env.DATABASE_URL), poolSizeFrom(process.env.DATABASE_POOL_MAX, 5));
const clock = process.env.STAYOPS_FIXED_NOW ? new FixedClock(new Date(process.env.STAYOPS_FIXED_NOW)) : systemClock;
const connection = { ...redisConnectionFrom(assertUsableConnectionUrl('REDIS_URL', process.env.REDIS_URL)), maxRetriesPerRequest: null };

const simulator = new SimulatedChannelAdapter();
/** Only the simulator exists. A connection for any real provider fails visibly rather than silently publishing nowhere. */
function adapterFor(c: { provider: string }): ChannelAdapter {
  if (c.provider !== simulator.provider) throw new Error(`No adapter is installed for provider "${c.provider}"`);
  return simulator;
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
console.log('StayOps worker running. Channel provider: simulator only.');
