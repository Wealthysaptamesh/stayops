// Connects one hotel to Channex: creates its property, room types and public rate plans there, maps them, and queues
// a 500-day full sync for the worker to send.
//   npx tsx --env-file=<settings file> scripts/channex-connect.ts --tenant <tenant id> --property <property id>
// Needs DATABASE_URL (stayops_app), CHANNEX_BASE_URL and CHANNEX_API_KEY. Prints IDs only, never the key.
// Channex's live server (app.channex.io) also needs --live-approved: publishing to real channels needs the owner's
// separate authorization, and Channex certification first. Staging (staging.channex.io) needs neither.
import { ChannexClient } from '@stayops/adapters';
import { connect, safeErrorMessage } from '@stayops/db';
import { systemClock } from '@stayops/domain';
import { connectChannex, makeCtx } from '@stayops/services';

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

try {
  const tenantId = argument('tenant');
  const propertyId = argument('property');
  const baseUrl = process.env.CHANNEX_BASE_URL;
  const apiKey = process.env.CHANNEX_API_KEY;
  const appUrl = process.env.DATABASE_URL;
  if (!baseUrl || !apiKey || !appUrl) throw new Error('DATABASE_URL, CHANNEX_BASE_URL and CHANNEX_API_KEY are required');
  const host = new URL(baseUrl).host;
  if (host !== 'staging.channex.io' && host !== 'app.channex.io') throw new Error('CHANNEX_BASE_URL must point at staging.channex.io or app.channex.io');
  if (host === 'app.channex.io' && !process.argv.includes('--live-approved')) throw new Error('This is the live Channex server. Pass --live-approved only with the owner’s authorization to publish to real channels.');
  const handle = await connect(appUrl, 2);
  try {
    const ctx = makeCtx({ db: handle.db, clock: systemClock }, tenantId, 'system:channex-connect');
    const result = await connectChannex(ctx, { propertyId, client: new ChannexClient({ baseUrl, apiKey }) });
    console.log(`Connected to Channex at ${host}: connection ${result.connectionId}, Channex property ${result.channexPropertyId}, ${result.mappings} room and rate mappings. A full sync is queued for the worker.`);
  } finally {
    await handle.close();
  }
} catch (err) {
  console.error(`Not connected: ${safeErrorMessage(err)}`);
  process.exitCode = 1;
}
