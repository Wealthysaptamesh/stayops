import { connect } from '@stayops/db';
import { FixedClock } from '@stayops/domain';
import pg from 'pg';
import { seedDemo } from './seed';

const adminUrl = process.env.DATABASE_ADMIN_URL;
const appUrl = process.env.DATABASE_URL;
if (!adminUrl || !appUrl) throw new Error('DATABASE_ADMIN_URL and DATABASE_URL are required');

const admin = new pg.Pool({ connectionString: adminUrl, max: 4 });
const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM tenants`);
if ((rows[0]?.n ?? 0) > 0) {
  await admin.end();
  throw new Error('This database already has data. Run `npm run db:reset` first to reseed.');
}
const handle = await connect(appUrl, 8);
const now = process.env.STAYOPS_FIXED_NOW ? new Date(process.env.STAYOPS_FIXED_NOW) : new Date();
const started = Date.now();
const result = await seedDemo({ db: handle.db, admin, clock: new FixedClock(now), now });
console.log(`Seeded synthetic demo data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`  Business date: ${result.businessDate}`);
console.log(`  Reservations created through the real services: ${result.summary.reservations}`);
await handle.close();
await admin.end();
