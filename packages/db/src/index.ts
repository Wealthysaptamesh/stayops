import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema/index';

export * from './schema/index';
export * from './safe-error';
export { schema };

// bigint columns are JS-safe integers in this application (paise and sequence ids).
pg.types.setTypeParser(20, (v) => Number(v));
// SUM(bigint) returns numeric. Left as a string, adding two sums silently concatenates them.
pg.types.setTypeParser(1700, (v) => Number(v));
// DATE stays a YYYY-MM-DD string. Parsing it into a JS Date would shift it by the server timezone.
pg.types.setTypeParser(1082, (v) => v);

export type Database = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface DbHandle {
  db: Database;
  pool: pg.Pool;
  close(): Promise<void>;
}

/** Connects as the runtime role. Fails closed if handed a role that can bypass row security. */
export async function connect(url: string, max = 10): Promise<DbHandle> {
  const pool = new pg.Pool({ connectionString: url, max });
  // An idle connection dropped by a failover or restart must not take the process down. The pool replaces it.
  pool.on('error', (err) => console.error(`Database connection lost: ${(err as { code?: string }).code ?? err.message}`));
  const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean; rolname: string }>(
    `SELECT rolsuper, rolbypassrls, rolname FROM pg_roles WHERE rolname = current_user`,
  );
  const role = rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    await pool.end();
    throw new Error(`Runtime database role ${role?.rolname ?? 'unknown'} can bypass row security; refusing to start`);
  }
  // An owner can switch row security off on its own tables, so it is not a runtime role even without those attributes.
  const { rows: owned } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user`);
  if ((owned[0]?.n ?? 0) > 0) {
    await pool.end();
    throw new Error(`Runtime database role ${role.rolname} owns tables; refusing to start`);
  }
  return { db: drizzle(pool, { schema }), pool, close: () => pool.end() };
}

const RETRYABLE = new Set(['40001', '40P01']);

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

/** Runs fn in a transaction with the tenant context set locally. Retries deadlocks and serialization failures. */
export async function withTenant<T>(db: Database, tenantId: string, fn: (tx: Tx) => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
        return fn(tx);
      });
    } catch (err) {
      const code = pgCode(err);
      if (!code || !RETRYABLE.has(code) || attempt >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 15 * attempt + Math.random() * 25));
    }
  }
}

export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = e?.code ?? e?.cause?.code;
  const name = e?.constraint ?? e?.cause?.constraint;
  return code === '23505' && (!constraint || name === constraint);
}
