import { recreateDatabase, runMigrations } from '../packages/db/src/admin';
import { testDatabaseUrls } from './database-urls';

/** Each run gets a freshly migrated database, so the migrations themselves are exercised every time. */
export default async function setup() {
  const { admin, appPassword } = testDatabaseUrls();
  await recreateDatabase(admin);
  await runMigrations(admin, appPassword);
}
