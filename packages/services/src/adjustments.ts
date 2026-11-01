import { randomUUID } from 'node:crypto';
import { schema, withTenant, type Tx } from '@stayops/db';
import { computeTax, type TaxResult } from '@stayops/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, invalid, notFound } from './errors';
import { getFolioTx, lockFolio, postChargeTx, rebalanceAllocations } from './folio';
import { ACCOUNTS } from './ledger';
import { audit, idempotent, rowsOf } from './support';

const requireReason = (reason: string) => {
  if (!reason.trim()) throw invalid('reason_required', 'A reason is required for any correction');
};

/** Tax on a changed amount, using the rates saved on the original charge. A correction never picks up newer rates. */
function taxAtOriginalRates(original: TaxResult, netMinor: number): TaxResult {
  const positive = computeTax(Math.abs(netMinor), {
    id: original.ruleId,
    category: 'correction',
    effectiveFrom: '0000-01-01',
    effectiveTo: null,
    inclusive: false,
    minRateMinor: 0,
    maxRateMinor: null,
    components: original.components.map((c) => ({ code: c.code, rateBp: c.rateBp })),
  });
  if (netMinor >= 0) return positive;
  return {
    ...positive,
    netMinor: -positive.netMinor,
    taxMinor: -positive.taxMinor,
    grossMinor: -positive.grossMinor,
    components: positive.components.map((c) => ({ ...c, amountMinor: -c.amountMinor })),
  };
}

const REVENUE: Record<string, string> = { room: ACCOUNTS.roomRevenue, addon: ACCOUNTS.addonRevenue, policy: ACCOUNTS.policyRevenue };

type Charge = typeof schema.folioCharges.$inferSelect;

async function loadCharge(tx: Tx, chargeId: string): Promise<Charge> {
  const [charge] = await tx.select().from(schema.folioCharges).where(eq(schema.folioCharges.id, chargeId));
  if (!charge) throw notFound('Charge');
  return charge;
}

/** What is left of a charge after everything already posted against it. */
async function remainingNet(tx: Tx, ctx: Ctx, charge: Charge): Promise<number> {
  const [row] = rowsOf<{ corrected: number }>(
    await tx.execute(sql`SELECT COALESCE(SUM(net_minor), 0) AS corrected FROM folio_charges WHERE tenant_id = ${ctx.tenantId}::uuid AND reverses_charge_id = ${charge.id}::uuid`),
  );
  return charge.netMinor + (row?.corrected ?? 0);
}

async function postCorrection(
  tx: Tx,
  ctx: Ctx,
  input: { original: Charge; folio: typeof schema.folios.$inferSelect; chargeKey: string; kind: 'adjustment' | 'reversal'; netMinor: number; description: string; businessDate: string; reason: string },
): Promise<string | null> {
  const { original } = input;
  const family = original.componentId ?? original.kind;
  const chargeId = await postChargeTx(tx, ctx, {
    folio: input.folio,
    chargeKey: input.chargeKey,
    kind: input.kind,
    componentId: family,
    sourceLineId: original.sourceLineId ?? undefined,
    itemId: original.itemId ?? undefined,
    description: input.description,
    serviceDate: original.serviceDate,
    businessDate: input.businessDate,
    tax: taxAtOriginalRates(original.taxSnapshot as TaxResult, input.netMinor),
    revenueAccount: REVENUE[family] ?? ACCOUNTS.addonRevenue,
    reversesChargeId: original.id,
  });
  if (chargeId) {
    await rebalanceAllocations(tx, ctx, input.folio, input.businessDate);
    await recordCloseInput(tx, ctx, { propertyId: input.folio.propertyId, businessDate: input.businessDate, sourceType: 'folio_charge', sourceId: chargeId });
    await audit(tx, ctx, { propertyId: input.folio.propertyId, action: `charge.${input.kind}`, entityType: 'folio_charge', entityId: chargeId, summary: { original: original.id, netMinor: input.netMinor }, reason: input.reason });
  }
  return chargeId;
}

/** Offsets a charge in full. The original stays on the bill and in the ledger. Replaying does nothing more. */
export async function reverseCharge(ctx: Ctx, input: { chargeId: string; reason: string }): Promise<void> {
  requireReason(input.reason);
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const original = await loadCharge(tx, input.chargeId);
    const { businessDate } = await closeFence(tx, ctx, original.propertyId);
    const folio = await lockFolio(tx, original.folioId);
    if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is final. Issue a credit note instead.');
    const left = await remainingNet(tx, ctx, original);
    if (left === 0) return;
    // Counted under the folio lock: a charge adjusted back up after a reversal can be reversed again, and a replay of
    // a finished reversal has already stopped at the line above.
    const [{ n } = { n: 0 }] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*) AS n FROM folio_charges WHERE tenant_id = ${ctx.tenantId}::uuid AND reverses_charge_id = ${original.id}::uuid`));
    await postCorrection(tx, ctx, { original, folio, chargeKey: `reversal:${original.id}:${n}`, kind: 'reversal', netMinor: -left, description: `Reversal: ${original.description}`, businessDate, reason: input.reason });
  });
}

export async function adjustCharge(ctx: Ctx, input: { chargeId: string; deltaNetMinor: number; reason: string; idempotencyKey: string }): Promise<void> {
  requireReason(input.reason);
  if (!Number.isInteger(input.deltaNetMinor) || input.deltaNetMinor === 0) throw invalid('invalid_amount', 'The change must be a non-zero whole number of paise');
  const { idempotencyKey, ...body } = input;
  await withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'charge.adjust', idempotencyKey, body, async () => {
      const original = await loadCharge(tx, input.chargeId);
      const { businessDate } = await closeFence(tx, ctx, original.propertyId);
      const folio = await lockFolio(tx, original.folioId);
      if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is final. Issue a credit note instead.');
      const left = await remainingNet(tx, ctx, original);
      if (left + input.deltaNetMinor < 0) throw invalid('adjustment_exceeds_charge', 'This would reduce the charge below zero', { remainingNetMinor: left });
      await postCorrection(tx, ctx, { original, folio, chargeKey: `adjust:${randomUUID()}`, kind: 'adjustment', netMinor: input.deltaNetMinor, description: `Adjustment: ${original.description}`, businessDate, reason: input.reason });
      return { ok: true };
    }),
  );
}

/**
 * Changes the price of one night. An unposted night simply gets a new price. A posted night gets an explicit, linked
 * adjustment for the difference: never a second full charge, and the closed day it belongs to stays as it was.
 */
export async function correctNightlyRate(ctx: Ctx, input: { itemId: string; serviceDate: string; netMinor: number; reason: string; componentId?: string }): Promise<void> {
  requireReason(input.reason);
  if (!Number.isInteger(input.netMinor) || input.netMinor <= 0) throw invalid('invalid_amount', 'The rate must be a positive whole number of paise');
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.reservationItems.propertyId, reservationId: schema.reservationItems.reservationId }).from(schema.reservationItems).where(eq(schema.reservationItems.id, input.itemId));
    if (!peek) throw notFound('Stay');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    // The same lock close and checkout take before reading a night, so a price cannot change under one that is posting.
    const [primary] = await tx.select({ id: schema.folios.id }).from(schema.folios).where(eq(schema.folios.reservationId, peek.reservationId)).orderBy(asc(schema.folios.createdAt)).limit(1);
    if (primary) await lockFolio(tx, primary.id);
    const [line] = await tx
      .select()
      .from(schema.chargeScheduleLines)
      .where(and(eq(schema.chargeScheduleLines.itemId, input.itemId), eq(schema.chargeScheduleLines.serviceDate, input.serviceDate), eq(schema.chargeScheduleLines.componentId, input.componentId ?? 'room')))
      .for('update');
    if (!line) throw notFound('That night');
    if (line.status === 'cancelled') throw invalid('invalid_state', 'This night was not charged, so it has no rate to correct');

    const tax = taxAtOriginalRates(line.taxSnapshot as TaxResult, input.netMinor);
    if (line.status === 'posted') {
      const [original] = await tx
        .select()
        .from(schema.folioCharges)
        .where(and(eq(schema.folioCharges.chargeKey, `night:${input.itemId}:${input.serviceDate}:${line.componentId}`)));
      if (!original) throw notFound('Posted charge');
      const folio = await lockFolio(tx, original.folioId);
      if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is final. Issue a credit note instead.');
      const delta = input.netMinor - (await remainingNet(tx, ctx, original));
      if (delta === 0) return;
      await postCorrection(tx, ctx, {
        original,
        folio,
        chargeKey: `correction:${line.id}:${line.scheduleVersion + 1}`,
        kind: 'adjustment',
        netMinor: delta,
        description: `Rate correction for ${input.serviceDate}`,
        businessDate,
        reason: input.reason,
      });
    } else if (input.serviceDate <= businessDate) {
      await recordCloseInput(tx, ctx, { propertyId: line.propertyId, businessDate, sourceType: 'charge_schedule_line', sourceId: line.id });
    }
    await tx
      .update(schema.chargeScheduleLines)
      .set({ baseMinor: input.netMinor, supplementMinor: 0, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, taxSnapshot: tax, scheduleVersion: line.scheduleVersion + 1 })
      .where(eq(schema.chargeScheduleLines.id, line.id));
    await audit(tx, ctx, { propertyId: line.propertyId, action: 'schedule.correct', entityType: 'charge_schedule_line', entityId: line.id, summary: { from: line.netMinor, to: input.netMinor, serviceDate: input.serviceDate, wasPosted: line.status === 'posted' }, reason: input.reason });
  });
}

/** Corrects a final invoice. The invoice is never changed; the note references it and carries its own number. */
export async function issueCreditNote(ctx: Ctx, input: { invoiceId: string; chargeId?: string; netMinor: number; reason: string; idempotencyKey: string }): Promise<{ id: string; number: string }> {
  requireReason(input.reason);
  if (!Number.isInteger(input.netMinor) || input.netMinor <= 0) throw invalid('invalid_amount', 'The credit must be a positive whole number of paise');
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'invoice.credit_note', idempotencyKey, body, async () => {
      const [invoice] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, input.invoiceId));
      if (!invoice) throw notFound('Invoice');
      if (invoice.kind !== 'invoice') throw invalid('invalid_state', 'A credit note cannot be credited');
      const { businessDate } = await closeFence(tx, ctx, invoice.propertyId);
      const folio = await lockFolio(tx, invoice.folioId);

      const [credited] = rowsOf<{ net: number }>(
        await tx.execute(sql`SELECT COALESCE(SUM((snapshot->>'netMinor')::bigint), 0) AS net FROM invoices WHERE tenant_id = ${ctx.tenantId}::uuid AND references_invoice_id = ${invoice.id}::uuid`),
      );
      const invoicedNet = Number((invoice.snapshot as { netMinor: number }).netMinor);
      if (input.netMinor > invoicedNet - (credited?.net ?? 0)) throw invalid('credit_exceeds_invoice', 'This is more than is left to credit on the invoice', { availableMinor: invoicedNet - (credited?.net ?? 0) });

      // Each part of the credit reverses the revenue and tax of the charge it came from, so a laundry credit never
      // posts as room revenue. Without a named charge it starts from the largest amount still standing.
      const all = await tx.select().from(schema.folioCharges).where(eq(schema.folioCharges.folioId, folio.id));
      const standing = all
        .filter((c) => !c.reversesChargeId && c.grossMinor > 0 && (!input.chargeId || c.id === input.chargeId))
        .map((c) => ({ charge: c, leftNet: c.netMinor + all.filter((x) => x.reversesChargeId === c.id).reduce((s, x) => s + x.netMinor, 0) }))
        .sort((a, b) => b.leftNet - a.leftNet);
      if (!standing.length) throw input.chargeId ? notFound('Charge') : invalid('invalid_state', 'This invoice has no charges to credit');

      const noteId = randomUUID();
      const tax = { netMinor: 0, taxMinor: 0, grossMinor: 0 };
      let toCredit = input.netMinor;
      for (const { charge, leftNet } of standing) {
        const take = Math.min(toCredit, leftNet);
        if (take <= 0) continue;
        await postCorrection(tx, ctx, { original: charge, folio, chargeKey: `credit:${noteId}:${charge.id}`, kind: 'adjustment', netMinor: -take, description: `Credit note: ${input.reason}`, businessDate, reason: input.reason });
        const part = taxAtOriginalRates(charge.taxSnapshot as TaxResult, take);
        tax.netMinor += part.netMinor;
        tax.taxMinor += part.taxMinor;
        tax.grossMinor += part.grossMinor;
        toCredit -= take;
      }
      if (toCredit > 0) throw invalid('credit_exceeds_invoice', 'This is more than is left to credit on this charge', { availableMinor: input.netMinor - toCredit });

      const [seq] = rowsOf<{ next_number: number }>(
        await tx.execute(sql`INSERT INTO invoice_sequences (tenant_id, property_id, series, next_number)
          VALUES (${ctx.tenantId}::uuid, ${invoice.propertyId}::uuid, 'CN', 2)
          ON CONFLICT (tenant_id, property_id, series) DO UPDATE SET next_number = invoice_sequences.next_number + 1
          RETURNING next_number`),
      );
      const number = `CN-${String((seq?.next_number as number) - 1).padStart(6, '0')}`;
      const view = await getFolioTx(tx, ctx, folio.id);
      await tx.insert(schema.invoices).values({
        id: noteId,
        tenantId: ctx.tenantId,
        propertyId: invoice.propertyId,
        folioId: folio.id,
        number,
        kind: 'credit_note',
        referencesInvoiceId: invoice.id,
        snapshot: { reason: input.reason, references: invoice.number, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, balanceAfterMinor: view.balanceMinor, currency: view.currency },
        totalMinor: -tax.grossMinor,
        issuedAt: ctx.clock.now(),
        businessDate,
        issuedBy: ctx.actor,
      });
      await audit(tx, ctx, { propertyId: invoice.propertyId, action: 'invoice.credit_note', entityType: 'invoice', entityId: noteId, summary: { number, references: invoice.number, netMinor: input.netMinor }, reason: input.reason });
      return { id: noteId, number };
    }),
  );
}
