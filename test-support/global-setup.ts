import { recreateDatabase, runMigrations } from '../packages/db/src/admin';

const ADMIN_URL = 'postgres://stayops_owner:REPLACE_ME@localhost:54329/stayops_test';

/** Each run gets a freshly migrated database, so the migrations themselves are exercised every time. */
export default async function setup() {
  await recreateDatabase(ADMIN_URL);
  await runMigrations(ADMIN_URL, 'REPLACE_ME');
}
