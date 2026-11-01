import { runMigrations } from './admin';

const adminUrl = process.env.DATABASE_ADMIN_URL;
const password = process.env.STAYOPS_APP_DB_PASSWORD;
if (!adminUrl || !password) throw new Error('DATABASE_ADMIN_URL and STAYOPS_APP_DB_PASSWORD are required');
await runMigrations(adminUrl, password);
console.log('Migrations applied');
