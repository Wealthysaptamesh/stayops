import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const withDatabase = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

/** Credentials come from the environment or the untracked .env, never from a tracked file. Tests always use stayops_test. */
export function testDatabaseUrls(): { admin: string; app: string; appPassword: string } {
  const envFile = path.join(root, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const { DATABASE_ADMIN_URL: admin, DATABASE_URL: app, STAYOPS_APP_DB_PASSWORD: appPassword } = process.env;
  if (!admin || !app || !appPassword) throw new Error('DATABASE_ADMIN_URL, DATABASE_URL and STAYOPS_APP_DB_PASSWORD are required. Run npm run secrets:init.');
  return { admin: withDatabase(admin, 'stayops_test'), app: withDatabase(app, 'stayops_test'), appPassword };
}
