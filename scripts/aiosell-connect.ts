// Connects one hotel to Aiosell: reads the hotel's room and rate plan codes from Aiosell, maps each StayOps room type and
// public rate plan to them, and queues a year of rates and availability for the next pass to send. Prints the codes.
//   npx tsx --env-file=<settings file> scripts/aiosell-connect.ts --tenant <tenant id> --property <property id> --hotel-code <code> [--meal-plans BAR=ep,BB=cp] --live-approved
// Needs DATABASE_URL (stayops_app) and AIOSELL_PARTNER_ID, AIOSELL_USERNAME and AIOSELL_PASSWORD. Aiosell has only a
// live server, so --live-approved is always required: publishing to real channels needs the owner's separate
// authorization. Prints IDs and codes only, never a credential.
import { connect, safeErrorMessage } from '@stayops/db';
import { systemClock } from '@stayops/domain';
import { aiosellClientFrom, connectAiosell, makeCtx } from '@stayops/services';

function argument(name: string, required = true): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  if (!value && required) throw new Error(`--${name} is required`);
  return value;
}

try {
  const tenantId = argument('tenant')!;
  const propertyId = argument('property')!;
  const hotelCode = argument('hotel-code')!;
  const mealPlans = Object.fromEntries((argument('meal-plans', false) ?? '').split(',').filter(Boolean).map((pair) => pair.split('=').map((s) => s.trim()) as [string, string]));
  const appUrl = process.env.DATABASE_URL;
  if (!appUrl) throw new Error('DATABASE_URL is required');
  if (!process.argv.includes('--live-approved')) throw new Error('Aiosell has only a live server. Pass --live-approved only with the owner’s authorization to publish to real channels.');
  const client = aiosellClientFrom(process.env);
  if (!client) throw new Error('AIOSELL_PARTNER_ID is required');
  const handle = await connect(appUrl, 2);
  try {
    const ctx = makeCtx({ db: handle.db, clock: systemClock }, tenantId, 'system:aiosell-connect');
    const result = await connectAiosell(ctx, { propertyId, hotelCode, client, mealPlans });
    console.log(`Connected to Aiosell: connection ${result.connectionId}, hotel code ${hotelCode}, ${result.mappings} room and rate mappings. A year of rates and availability is queued.`);
    console.log(`Booking address for Aiosell: <APP_BASE_URL>/api/channels/aiosell/${result.connectionId}/reservations, with Basic Auth user "aiosell" and the password AIOSELL_WEBHOOK_SECRET.`);
    console.log('Codes StayOps will send:');
    for (const c of result.codes) console.log(`  roomCode ${c.roomCode}, rateplanCode ${c.rateplanCode}`);
    if (result.skipped.length) console.log(`Not sent (more guests than the room type's base occupancy): ${result.skipped.join(', ')}`);
  } finally {
    await handle.close();
  }
} catch (err) {
  console.error(`Not connected: ${safeErrorMessage(err)}`);
  process.exitCode = 1;
}
