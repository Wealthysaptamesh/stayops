import { randomUUID } from 'node:crypto';
import { schema, withTenant } from '@stayops/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence } from './close-fence';
import { conflict, invalid, notFound } from './errors';
import { currencyOf, getFolioTx, lockFolio, recordPaymentTx } from './folio';
import { ACCOUNTS, postJournal } from './ledger';
import { audit, idempotent, rowsOf } from './support';

export interface SettlementInput {
  propertyId: string;
  payerType: 'ota' | 'company' | 'agent';
  payerName: string;
  reference: string;
  receivedMinor: number;
  commissionMinor: number;
  otherDeductionsMinor?: number;
  receivedOn: string;
  matches: Array<{ folioId: string; amountMinor: number }>;
  idempotencyKey: string;
}

const METHOD = { ota: 'ota_collected', company: 'company_credit', agent: 'company_credit' } as const;

/**
 * Money from a channel or company arrives net of what they keep. The bank gets the cash, commission and deductions
 * become expenses, and matched bills are cleared through a clearing account, so nothing is counted twice.
 */
export async function recordSettlement(ctx: Ctx, input: SettlementInput): Promise<{ id: string }> {
  const other = input.otherDeductionsMinor ?? 0;
  for (const value of [input.receivedMinor, input.commissionMinor, other]) {
    if (!Number.isInteger(value) || value < 0) throw invalid('invalid_amount', 'Amounts must be whole paise and not negative');
  }
  if (!input.matches.length) throw invalid('no_matches', 'Match this settlement to at least one bill');
  const matched = input.matches.reduce((s, m) => s + m.amountMinor, 0);
  if (matched !== input.receivedMinor + input.commissionMinor + other) {
    throw invalid('settlement_mismatch', 'Received plus commission and deductions must equal the bills being cleared', { matchedMinor: matched, settlementMinor: input.receivedMinor + input.commissionMinor + other });
  }
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'settlement.record', idempotencyKey, body, async () => {
      const { businessDate } = await closeFence(tx, ctx, input.propertyId);
      const [existing] = await tx.select({ id: schema.settlements.id }).from(schema.settlements).where(and(eq(schema.settlements.propertyId, input.propertyId), eq(schema.settlements.payerType, input.payerType), eq(schema.settlements.reference, input.reference)));
      if (existing) throw conflict('duplicate_settlement', `A settlement with reference ${input.reference} is already recorded`);

      const settlementId = randomUUID();
      const journal = await postJournal(tx, ctx, {
        propertyId: input.propertyId,
        postingKey: `settlement:${settlementId}`,
        sourceType: 'settlement',
        sourceId: settlementId,
        serviceDate: input.receivedOn,
        businessDate,
        memo: `${input.payerName} ${input.reference}`,
        currency: await currencyOf(tx, input.propertyId),
        lines: [
          { account: ACCOUNTS.bank, debit: input.receivedMinor },
          { account: ACCOUNTS.otaCommission, debit: input.commissionMinor },
          { account: ACCOUNTS.operatingExpense, debit: other },
          { account: ACCOUNTS.settlementClearing, credit: matched },
        ],
      });
      await tx.insert(schema.settlements).values({
        id: settlementId,
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        payerType: input.payerType,
        payerName: input.payerName,
        reference: input.reference,
        receivedMinor: input.receivedMinor,
        commissionMinor: input.commissionMinor,
        otherDeductionsMinor: other,
        receivedOn: input.receivedOn,
        businessDate,
        journalEntryId: journal.id,
        createdBy: ctx.actor,
      });

      // Deterministic order, so two settlements touching the same bills cannot deadlock.
      for (const match of [...input.matches].sort((a, b) => a.folioId.localeCompare(b.folioId))) {
        if (!Number.isInteger(match.amountMinor) || match.amountMinor <= 0) throw invalid('invalid_amount', 'Each match must be a positive amount');
        const folio = await lockFolio(tx, match.folioId);
        if (folio.propertyId !== input.propertyId) throw notFound('Folio');
        const payerMatches = folio.payerType === input.payerType || (input.payerType === 'agent' && folio.payerType === 'company') || (input.payerType === 'company' && folio.payerType === 'agent');
        if (!payerMatches) throw invalid('wrong_payer', 'This bill is owed by someone else');
        const view = await getFolioTx(tx, ctx, folio.id);
        if (match.amountMinor > view.balanceMinor) throw invalid('match_exceeds_balance', 'This is more than the bill owes', { balanceMinor: view.balanceMinor, folioId: folio.id });
        const paymentId = await recordPaymentTx(tx, ctx, { folio, method: METHOD[input.payerType], amountMinor: match.amountMinor, businessDate, reference: input.reference });
        await tx.insert(schema.settlementMatches).values({ tenantId: ctx.tenantId, settlementId, folioId: folio.id, amountMinor: match.amountMinor, paymentId });
      }
      await audit(tx, ctx, { propertyId: input.propertyId, action: 'settlement.record', entityType: 'settlement', entityId: settlementId, summary: { reference: input.reference, receivedMinor: input.receivedMinor, commissionMinor: input.commissionMinor, bills: input.matches.length } });
      return { id: settlementId };
    }),
  );
}

export async function listSettlements(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.settlements).where(eq(schema.settlements.propertyId, propertyId)).orderBy(sql`${schema.settlements.createdAt} DESC`).limit(100));
}

export interface OpenReceivable {
  folioId: string;
  reservationId: string;
  reservationCode: string;
  externalRef: string | null;
  guestName: string;
  payerType: string;
  balanceMinor: number;
}

/** Bills still owed by a channel or company, to tick off against a remittance advice. */
export async function openReceivables(ctx: Ctx, input: { propertyId: string; payerType: 'ota' | 'company' | 'agent' }): Promise<OpenReceivable[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ folio_id: string; reservation_id: string; code: string; external_ref: string | null; guest: string; payer_type: string; balance: number }>(
      await tx.execute(sql`
        SELECT * FROM (
          SELECT f.id AS folio_id, r.id AS reservation_id, r.code, r.external_ref, g.full_name AS guest, f.payer_type,
            COALESCE((SELECT SUM(c.gross_minor) FROM folio_charges c WHERE c.tenant_id = f.tenant_id AND c.folio_id = f.id), 0)
            - COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.tenant_id = f.tenant_id AND p.folio_id = f.id), 0)
            + COALESCE((SELECT SUM(x.amount_minor) FROM refunds x JOIN payments p2 ON p2.tenant_id = x.tenant_id AND p2.id = x.payment_id WHERE x.tenant_id = f.tenant_id AND p2.folio_id = f.id AND x.status = 'completed'), 0) AS balance
          FROM folios f JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
          JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE f.tenant_id = ${ctx.tenantId}::uuid AND f.property_id = ${input.propertyId}::uuid AND f.payer_type = ${input.payerType}
        ) x WHERE balance > 0 ORDER BY code`),
    );
    return rows.map((r) => ({ folioId: r.folio_id, reservationId: r.reservation_id, reservationCode: r.code, externalRef: r.external_ref, guestName: r.guest, payerType: r.payer_type, balanceMinor: r.balance }));
  });
}
