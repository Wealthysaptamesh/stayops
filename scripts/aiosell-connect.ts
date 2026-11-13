// Connects one hotel to Aiosell: maps its room types and public rate plans by code, and queues a year of rates and
// availability for the next pass to send. Prints the codes to give Aiosell's team for mapping to the channels.
//   npx tsx --env-file=<settings file> scripts/aiosell-connect.ts --tenant <tenant id> --property <property id> --hotel-code <code> --live-approved
// Needs DATABASE_URL (stayops_app). Aiosell has only a live server, so --live-approved is always required: publishing
// to real channels needs the owner's separate authorization. Prints IDs and codes only.
import { connect, safeErrorMessage } from '@stayops/db';
import { systemClock } from '@stayops/domain';
import { connectAiosell, makeCtx } from '@stayops/services';

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

try {
  const tenantId = argument('tenant');
  const propertyId = argument('property');
  const hotelCode = argument('hotel-code');
  const appUrl = process.env.DATABASE_URL;
  if (!appUrl) throw new Error('DATABASE_URL is required');
  if (!process.argv.includes('--live-approved')) throw new Error('Aiosell has only a live server. Pass --live-approved only with the owner’s authorization to publish to real channels.');
  const handle = await connect(appUrl, 2);
  try {
    const ctx = makeCtx({ db: handle.db, clock: systemClock }, tenantId, 'system:aiosell-connect');
    const result = await connectAiosell(ctx, { propertyId, hotelCode });
    console.log(`Connected to Aiosell: connection ${result.connectionId}, hotel code ${hotelCode}, ${result.mappings} room and rate mappings. A year of rates and availability is queued.`);
    console.log(`Booking address for Aiosell: <APP_BASE_URL>/api/channels/aiosell/${result.connectionId}/reservations, with the header Authorization: Bearer <AIOSELL_WEBHOOK_SECRET>.`);
    console.log('Codes to give Aiosell:');
    for (const c of result.codes) console.log(`  roomCode ${c.roomCode}, rateplanCode ${c.rateplanCode}`);
  } finally {
    await handle.close();
  }
} catch (err) {
  console.error(`Not connected: ${safeErrorMessage(err)}`);
  process.exitCode = 1;
}
