import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Creates the non-owner runtime role if missing. Password comes from the environment, never from a migration. */
export async function ensureRuntimeRole(adminUrl: string, password: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const { rowCount } = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'stayops_app'`);
    const literal = password.replace(/'/g, "''");
    if (!rowCount) {
      await client.query(`CREATE ROLE stayops_app LOGIN PASSWORD '${literal}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    } else {
      await client.query(`ALTER ROLE stayops_app LOGIN PASSWORD '${literal}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    }
    await client.query(`GRANT USAGE ON SCHEMA public TO stayops_app`);
  } finally {
    await client.end();
  }
}

export async function runMigrations(adminUrl: string, appPassword: string): Promise<void> {
  await ensureRuntimeRole(adminUrl, appPassword);
  const pool = new pg.Pool({ connectionString: adminUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder });
  } finally {
    await pool.end();
  }
}

/** Recreates a database. Refuses any name that is not clearly a local stayops database. */
export async function recreateDatabase(adminUrl: string): Promise<void> {
  const url = new URL(adminUrl);
  const name = url.pathname.slice(1);
  if (!/^stayops(_test)?$/.test(name) || !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error(`Refusing to recreate database ${name} on ${url.hostname}`);
  }
  const maintenance = new URL(adminUrl);
  maintenance.pathname = '/postgres';
  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}
