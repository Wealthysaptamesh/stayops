import { schema, withTenant, type Tx } from '@stayops/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { rowsOf } from './support';

export const ACCOUNTS = {
  cash: '1000',
  bank: '1010',
  gatewayClearing: '1020',
  settlementClearing: '1025',
  guestReceivable: '1100',
  companyReceivable: '1110',
  otaReceivable: '1120',
  inputTax: '1300',
  stock: '1400',
  vendorPayable: '2000',
  goodsNotBilled: '2010',
  guestDeposits: '2100',
  roomRevenue: '4000',
  addonRevenue: '4010',
  policyRevenue: '4020',
  otaCommission: '5000',
  operatingExpense: '5100',
  gatewayFees: '5110',
  cashOverShort: '5900',
} as const;

export const taxAccountCode = (component: string) => `2200-${component}`;

export interface JournalLine {
  account: string;
  debit?: number;
  credit?: number;
}

export interface JournalInput {
  propertyId: string;
  postingKey: string;
  sourceType: string;
  sourceId: string;
  serviceDate: string;
  businessDate: string;
  memo?: string;
  currency: string;
  reversesEntryId?: string;
  lines: JournalLine[];
}

async function accountIds(tx: Tx, ctx: Ctx, propertyId: string, codes: readonly string[]): Promise<Map<string, string>> {
  const taxCodes = codes.filter((c) => c.startsWith('2200-'));
  for (const code of taxCodes) {
    await tx.execute(sql`INSERT INTO accounts (tenant_id, property_id, code, name, type)
      VALUES (${ctx.tenantId}::uuid, ${propertyId}::uuid, ${code}, ${`Tax payable ${code.slice(5)}`}, 'liability')
      ON CONFLICT DO NOTHING`);
  }
  const rows = await tx
    .select({ id: schema.accounts.id, code: schema.accounts.code })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.tenantId, ctx.tenantId), eq(schema.accounts.propertyId, propertyId)));
  return new Map(rows.map((r) => [r.code, r.id]));
}

/**
 * The only way money reaches the ledger. Idempotent on posting key: a replay returns the original entry and
 * posts nothing. Balance is enforced by a deferred trigger at commit.
 */
export async function postJournal(tx: Tx, ctx: Ctx, input: JournalInput): Promise<{ id: string; created: boolean }> {
  const lines = input.lines.filter((l) => (l.debit ?? 0) > 0 || (l.credit ?? 0) > 0);
  const [entry] = await tx
    .insert(schema.journalEntries)
    .values({
      tenantId: ctx.tenantId,
      propertyId: input.propertyId,
      postingKey: input.postingKey,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      serviceDate: input.serviceDate,
      businessDate: input.businessDate,
      memo: input.memo ?? '',
      reversesEntryId: input.reversesEntryId,
      currency: input.currency,
      postedAt: ctx.clock.now(),
      postedBy: ctx.actor,
    })
    .onConflictDoNothing({ target: [schema.journalEntries.tenantId, schema.journalEntries.postingKey] })
    .returning({ id: schema.journalEntries.id });
  if (!entry) {
    const [existing] = await tx
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, ctx.tenantId), eq(schema.journalEntries.postingKey, input.postingKey)));
    return { id: existing?.id as string, created: false };
  }
  const ids = await accountIds(tx, ctx, input.propertyId, lines.map((l) => l.account));
  await tx.insert(schema.journalLines).values(
    lines.map((l) => {
      const accountId = ids.get(l.account);
      if (!accountId) throw new Error(`Account ${l.account} is not configured for this property`);
      return { tenantId: ctx.tenantId, entryId: entry.id, accountId, debitMinor: l.debit ?? 0, creditMinor: l.credit ?? 0 };
    }),
  );
  return { id: entry.id, created: true };
}

/** Net balance per account code, debit positive. Optionally through a business date. */
export async function ledgerBalances(ctx: Ctx, propertyId: string, through?: string): Promise<Record<string, number>> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ code: string; net: number }>(
      await tx.execute(sql`
        SELECT a.code, COALESCE(SUM(l.debit_minor), 0) - COALESCE(SUM(l.credit_minor), 0) AS net
        FROM journal_lines l
        JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
        JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
        WHERE l.tenant_id = ${ctx.tenantId}::uuid AND e.property_id = ${propertyId}::uuid
          ${through ? sql`AND e.business_date <= ${through}::date` : sql``}
        GROUP BY a.code`),
    );
    return Object.fromEntries(rows.map((r) => [r.code, r.net]));
  });
}

export interface TrialBalance {
  accounts: Array<{ code: string; name: string; type: string; debitMinor: number; creditMinor: number; netMinor: number }>;
  totalDebitMinor: number;
  totalCreditMinor: number;
}

export async function trialBalance(ctx: Ctx, propertyId: string, through?: string): Promise<TrialBalance> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ code: string; name: string; type: string; debit: number; credit: number }>(
      await tx.execute(sql`
        SELECT a.code, a.name, a.type, COALESCE(SUM(l.debit_minor), 0) AS debit, COALESCE(SUM(l.credit_minor), 0) AS credit
        FROM accounts a
        LEFT JOIN journal_lines l ON l.tenant_id = a.tenant_id AND l.account_id = a.id
        LEFT JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
        WHERE a.tenant_id = ${ctx.tenantId}::uuid AND a.property_id = ${propertyId}::uuid
          ${through ? sql`AND (e.business_date IS NULL OR e.business_date <= ${through}::date)` : sql``}
        GROUP BY a.code, a.name, a.type ORDER BY a.code`),
    );
    const accounts = rows.map((r) => ({ code: r.code, name: r.name, type: r.type, debitMinor: r.debit, creditMinor: r.credit, netMinor: r.debit - r.credit }));
    return {
      accounts,
      totalDebitMinor: accounts.reduce((s, a) => s + a.debitMinor, 0),
      totalCreditMinor: accounts.reduce((s, a) => s + a.creditMinor, 0),
    };
  });
}
