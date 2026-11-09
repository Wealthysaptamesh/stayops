// Provisions one real hotel from a JSON file. Meant for a production database: no synthetic data, no reservation.
//   npx tsx --env-file=<settings file> packages/seed/src/provision-cli.ts --file <hotel file>
// Needs DATABASE_ADMIN_URL (the owner) and DATABASE_URL (stayops_app). Prints identifiers only, never a file value.
import { readFileSync } from 'node:fs';
import { connect, safeErrorMessage } from '@stayops/db';
import { systemClock } from '@stayops/domain';
import pg from 'pg';
import { provisionTenant, readProvisionInput } from './provision';

const index = process.argv.indexOf('--file');
const file = index > 0 ? process.argv[index + 1] : undefined;
const adminUrl = process.env.DATABASE_ADMIN_URL;
const appUrl = process.env.DATABASE_URL;

try {
  if (!file) throw new Error('--file <hotel file> is required. Start from docs/beta/production-hotel.template.json');
  if (!adminUrl || !appUrl) throw new Error('DATABASE_ADMIN_URL and DATABASE_URL are required');
  const input = readProvisionInput(JSON.parse(readFileSync(file, 'utf8')));
  const admin = new pg.Pool({ connectionString: adminUrl, max: 2 });
  const handle = await connect(appUrl, 2);
  try {
    const result = await provisionTenant({ db: handle.db, admin, clock: systemClock }, input);
    console.log(`Provisioned tenant ${result.tenantId}, property ${result.propertyId}, owner ${result.ownerUserId}${result.siteId ? `, site ${result.siteId}` : ''}.`);
  } finally {
    await handle.close();
    await admin.end();
  }
} catch (err) {
  console.error(`Provisioning refused: ${safeErrorMessage(err)}`);
  process.exitCode = 1;
}
