import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, schema, withTenant, type DbHandle } from '../src/index';
import { closeTestDb, createTenant, testAdmin, testDb } from '../../../test-support/fixtures';

describe('tenant row security', () => {
  let h: DbHandle;
  let a: string;
  let b: string;
  let propertyA: string;

  beforeAll(async () => {
    h = await testDb();
    a = await createTenant('A');
    b = await createTenant('B');
    await withTenant(h.db, a, async (tx) => {
      const [p] = await tx
        .insert(schema.properties)
        .values({ tenantId: a, name: 'A Hotel', legalName: 'A Hotel' })
        .returning({ id: schema.properties.id });
      propertyA = p?.id as string;
    });
    await withTenant(h.db, b, async (tx) => {
      await tx.insert(schema.properties).values({ tenantId: b, name: 'B Hotel', legalName: 'B Hotel' });
    });
  });

  afterAll(closeTestDb);

  it('refuses to start with a role that can bypass row security', async () => {
    await expect(connect(process.env.TEST_DATABASE_ADMIN_URL as string)).rejects.toThrow(/bypass row security/);
  });

  it('shows only the current tenant', async () => {
    const rows = await withTenant(h.db, a, (tx) => tx.select().from(schema.properties));
    expect(rows.map((r) => r.tenantId)).toEqual([a]);
  });

  it('shows nothing without a tenant context', async () => {
    const { rows } = await h.pool.query(`SELECT * FROM properties`);
    expect(rows).toEqual([]);
  });

  it('does not leak context across pooled connections after a transaction ends', async () => {
    await withTenant(h.db, a, (tx) => tx.select().from(schema.properties));
    for (let i = 0; i < 30; i++) {
      const { rows } = await h.pool.query(`SELECT * FROM properties`);
      expect(rows).toEqual([]);
    }
  });

  it('rejects writing a row for another tenant', async () => {
    await expect(
      withTenant(h.db, a, (tx) => tx.insert(schema.properties).values({ tenantId: b, name: 'x', legalName: 'x' })),
    ).rejects.toThrow();
  });

  it('cannot update or delete another tenant rows', async () => {
    const updated = await withTenant(h.db, b, async (tx) =>
      tx.execute(sql`UPDATE properties SET name = 'hijack' WHERE id = ${propertyA}`),
    );
    expect(updated.rowCount).toBe(0);
    const deleted = await withTenant(h.db, b, async (tx) => tx.execute(sql`DELETE FROM properties WHERE id = ${propertyA}`));
    expect(deleted.rowCount).toBe(0);
  });

  it('rejects a cross-tenant reference through the composite foreign key', async () => {
    await expect(
      withTenant(h.db, b, (tx) =>
        tx.insert(schema.roomTypes).values({ tenantId: b, propertyId: propertyA, code: 'X', name: 'X' }),
      ),
    ).rejects.toThrow();
  });

  it('applies forced row security and a policy to every tenant table', async () => {
    const { rows } = await testAdmin().query<{ table_name: string; forced: boolean; policies: string }>(`
      SELECT c.table_name, cl.relforcerowsecurity AS forced,
             (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.table_name) AS policies
      FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
      JOIN pg_class cl ON cl.relname = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'`);
    expect(rows.length).toBeGreaterThan(30);
    for (const r of rows) {
      expect({ table: r.table_name, forced: r.forced, hasPolicy: Number(r.policies) > 0 }).toEqual({
        table: r.table_name,
        forced: true,
        hasPolicy: true,
      });
    }
  });

  it('leaves only allowlisted public tables without tenant_id', async () => {
    const { rows } = await testAdmin().query<{ table_name: string }>(`
      SELECT t.table_name FROM information_schema.tables t
      WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
                        WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'tenant_id')`);
    expect(rows.map((r) => r.table_name).sort()).toEqual(['tenants', 'user_identities']);
  });

  it('does not let the runtime role create tenants', async () => {
    await expect(h.pool.query(`INSERT INTO tenants (name) VALUES ('rogue')`)).rejects.toThrow(/permission denied|row-level/);
  });
});

describe('ledger immutability', () => {
  let h: DbHandle;
  let tenant: string;
  let propertyId: string;
  let cash: string;
  let revenue: string;

  const entry = (overrides: Partial<typeof schema.journalEntries.$inferInsert> = {}) => ({
    tenantId: tenant,
    propertyId,
    postingKey: randomUUID(),
    sourceType: 'test',
    sourceId: randomUUID(),
    serviceDate: '2026-11-02',
    businessDate: '2026-11-02',
    currency: 'INR',
    postedAt: new Date(),
    postedBy: 'test',
    ...overrides,
  });

  beforeAll(async () => {
    h = await testDb();
    tenant = await createTenant('Ledger');
    await withTenant(h.db, tenant, async (tx) => {
      const [p] = await tx
        .insert(schema.properties)
        .values({ tenantId: tenant, name: 'L', legalName: 'L' })
        .returning({ id: schema.properties.id });
      propertyId = p?.id as string;
      const [c] = await tx
        .insert(schema.accounts)
        .values({ tenantId: tenant, propertyId, code: '1000', name: 'Cash', type: 'asset' })
        .returning({ id: schema.accounts.id });
      const [r] = await tx
        .insert(schema.accounts)
        .values({ tenantId: tenant, propertyId, code: '4000', name: 'Revenue', type: 'revenue' })
        .returning({ id: schema.accounts.id });
      cash = c?.id as string;
      revenue = r?.id as string;
    });
  });

  afterAll(closeTestDb);

  it('accepts a balanced entry', async () => {
    await withTenant(h.db, tenant, async (tx) => {
      const [e] = await tx.insert(schema.journalEntries).values(entry()).returning({ id: schema.journalEntries.id });
      await tx.insert(schema.journalLines).values([
        { tenantId: tenant, entryId: e?.id as string, accountId: cash, debitMinor: 100 },
        { tenantId: tenant, entryId: e?.id as string, accountId: revenue, creditMinor: 100 },
      ]);
    });
  });

  it('rejects an unbalanced entry at commit', async () => {
    await expect(
      withTenant(h.db, tenant, async (tx) => {
        const [e] = await tx.insert(schema.journalEntries).values(entry()).returning({ id: schema.journalEntries.id });
        await tx.insert(schema.journalLines).values([
          { tenantId: tenant, entryId: e?.id as string, accountId: cash, debitMinor: 100 },
          { tenantId: tenant, entryId: e?.id as string, accountId: revenue, creditMinor: 90 },
        ]);
      }),
    ).rejects.toThrow();
  });

  it('rejects an entry with no lines at commit', async () => {
    await expect(withTenant(h.db, tenant, (tx) => tx.insert(schema.journalEntries).values(entry()))).rejects.toThrow();
  });

  it('denies the runtime role update and delete on posted lines', async () => {
    const cause = async (p: Promise<unknown>) => {
      try {
        await p;
        return 'no error';
      } catch (e) {
        return String((e as { cause?: { message?: string } }).cause?.message);
      }
    };
    expect(await cause(withTenant(h.db, tenant, (tx) => tx.execute(sql`UPDATE journal_lines SET debit_minor = 1`)))).toMatch(/permission denied/);
    expect(await cause(withTenant(h.db, tenant, (tx) => tx.execute(sql`DELETE FROM journal_entries`)))).toMatch(/permission denied/);
  });

  it('the runtime role holds no update or delete grant on any append-only table', async () => {
    const { rows: tables } = await testAdmin().query<{ table_name: string }>(`
      SELECT c.relname AS table_name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = c.relname || '_immutable'`);
    expect(tables.map((t) => t.table_name)).toEqual(expect.arrayContaining(['journal_entries', 'journal_lines', 'folio_charges', 'payments', 'payment_allocations', 'invoices', 'day_close_snapshots', 'audit_log', 'attendance_punches', 'stock_movements', 'bill_payments', 'settlement_matches']));
    const { rows: grants } = await testAdmin().query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
       WHERE grantee = 'stayops_app' AND privilege_type IN ('UPDATE', 'DELETE') AND table_name = ANY($1)`,
      [tables.map((t) => t.table_name)],
    );
    expect(grants).toEqual([]);
  });

  it('stops even the owner role from rewriting a posted entry', async () => {
    await expect(testAdmin().query(`UPDATE journal_entries SET memo = 'rewritten' WHERE tenant_id = '${tenant}'`)).rejects.toThrow(/append-only/);
  });
});
