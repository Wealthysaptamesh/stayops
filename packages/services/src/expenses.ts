import { schema, withTenant } from '@stayops/db';
import { eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { invalid, notFound } from './errors';
import { currencyOf, openShiftFor } from './folio';
import { ACCOUNTS, postJournal } from './ledger';
import { audit } from './support';

const PAID_VIA = { cash: ACCOUNTS.cash, bank: ACCOUNTS.bank, payable: ACCOUNTS.vendorPayable } as const;

export async function createExpense(
  ctx: Ctx,
  input: { propertyId: string; category: string; description: string; netMinor: number; taxMinor?: number; paidVia: 'cash' | 'bank' | 'payable'; vendorName?: string; receiptRef?: string; serviceDate?: string },
): Promise<{ id: string; status: string }> {
  if (!Number.isInteger(input.netMinor) || input.netMinor <= 0) throw invalid('invalid_amount', 'Amount must be a positive whole number of paise');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const { businessDate } = await closeFence(tx, ctx, input.propertyId);
    // Cash leaves a drawer when it is spent, not when the expense is approved. Tying it to the shift keeps the count true.
    const shift = input.paidVia === 'cash' ? await openShiftFor(tx, ctx, input.propertyId) : undefined;
    if (input.paidVia === 'cash' && !shift) throw invalid('shift_required', 'Open a cash shift before paying from cash');
    const [row] = await tx
      .insert(schema.expenses)
      .values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        category: input.category,
        description: input.description,
        vendorName: input.vendorName,
        netMinor: input.netMinor,
        taxMinor: input.taxMinor ?? 0,
        paidVia: input.paidVia,
        shiftId: shift?.id,
        receiptRef: input.receiptRef,
        status: 'pending_approval',
        serviceDate: input.serviceDate ?? businessDate,
        businessDate,
        createdBy: ctx.actor,
      })
      .returning({ id: schema.expenses.id, status: schema.expenses.status });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'expense.create', entityType: 'expense', entityId: row?.id as string, summary: { category: input.category, netMinor: input.netMinor } });
    return row as { id: string; status: string };
  });
}

/** Approval is what posts. A rejected or waiting expense has no ledger effect. */
export async function decideExpense(ctx: Ctx, input: { expenseId: string; approve: boolean; reason?: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.expenses.propertyId }).from(schema.expenses).where(eq(schema.expenses.id, input.expenseId));
    if (!peek) throw notFound('Expense');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [e] = await tx.select().from(schema.expenses).where(eq(schema.expenses.id, input.expenseId)).for('update');
    if (!e) throw notFound('Expense');
    if (e.status !== 'pending_approval') throw invalid('invalid_state', 'This expense has already been decided');
    let journalEntryId: string | undefined;
    if (input.approve) {
      const total = e.netMinor + e.taxMinor;
      const journal = await postJournal(tx, ctx, {
        propertyId: e.propertyId,
        postingKey: `expense:${e.id}`,
        sourceType: 'expense',
        sourceId: e.id,
        serviceDate: e.serviceDate,
        businessDate,
        memo: e.description,
        currency: await currencyOf(tx, e.propertyId),
        lines: [
          { account: ACCOUNTS.operatingExpense, debit: e.netMinor },
          { account: ACCOUNTS.inputTax, debit: e.taxMinor },
          { account: PAID_VIA[e.paidVia], credit: total },
        ],
      });
      journalEntryId = journal.id;
      await recordCloseInput(tx, ctx, { propertyId: e.propertyId, businessDate, sourceType: 'expense', sourceId: e.id });
    }
    await tx
      .update(schema.expenses)
      .set({ status: input.approve ? 'approved' : 'rejected', approvedBy: ctx.actor, journalEntryId, version: sql`${schema.expenses.version} + 1` })
      .where(eq(schema.expenses.id, e.id));
    await audit(tx, ctx, { propertyId: e.propertyId, action: input.approve ? 'expense.approve' : 'expense.reject', entityType: 'expense', entityId: e.id, reason: input.reason });
  });
}
