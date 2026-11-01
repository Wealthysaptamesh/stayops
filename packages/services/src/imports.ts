import { createHash } from 'node:crypto';
import { isUniqueViolation, schema, withTenant, type Tx } from '@stayops/db';
import { computeTax, eachNight, selectTaxRule, type BookingSource, type TaxRule } from '@stayops/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, DomainError, invalid, notFound } from './errors';
import { openException } from './distribution';
import { currencyOf, postChargeTx } from './folio';
import { loadTaxRules, type PricedNight } from './quotes';
import { createReservationTx } from './reservations';
import { audit, rowsOf } from './support';

export type ImportKind = 'reservations' | 'opening_balances';

const MAX_ROWS = 5_000;
const OPENING_EQUITY = '3000';
const SOURCES = new Set<string>(['ota', 'website', 'walk_in', 'phone', 'whatsapp', 'corporate', 'agent', 'other']);

const COLUMNS: Record<ImportKind, string[]> = {
  reservations: ['external_ref', 'guest_name', 'room_type', 'rate_plan', 'check_in', 'check_out', 'adults', 'children', 'nightly_net'],
  opening_balances: ['external_ref', 'payer_name', 'payer_type', 'amount'],
};

/** RFC 4180: quoted fields, doubled quotes and either line ending. Headers are matched case-insensitively. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  // Spreadsheets often save a byte-order mark at the start, which would otherwise end up in the first column name.
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows;
  if (!header) return [];
  const names = header.map((h) => h.trim().toLowerCase());
  return body.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(names.map((name, i) => [name, (r[i] ?? '').trim()])));
}

function amountToMinor(value: string): number | null {
  const clean = value.replace(/[₹,\s]/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}

const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

export interface ImportRowView {
  rowNumber: number;
  externalRef: string | null;
  status: 'valid' | 'rejected' | 'duplicate' | 'imported';
  reason: string | null;
  note: string | null;
  amountMinor: number;
  label: string;
}

export interface ImportSummary {
  total: number;
  valid: number;
  rejected: number;
  duplicate: number;
  totalMinor: number;
}

export interface ImportPreview {
  batchId: string;
  kind: ImportKind;
  status: 'previewed' | 'committed';
  summary: ImportSummary;
  rows: ImportRowView[];
}

interface ReservationPayload {
  ref: string;
  guest: { fullName: string; phone?: string; email?: string };
  productId: string;
  ratePlanId: string;
  checkIn: string;
  originalCheckIn: string;
  checkOut: string;
  adults: number;
  children: number;
  nightlyMinor: number;
  source: BookingSource;
  connectionId?: string;
  note?: string;
  amountMinor: number;
  label: string;
}

interface BalancePayload {
  ref: string;
  payerName: string;
  payerType: 'guest' | 'company' | 'agent';
  reference: string;
  amountMinor: number;
  label: string;
}

const storedRef = (kind: ImportKind, ref: string) => `${kind === 'reservations' ? 'res' : 'bal'}:${ref}`;

type Validated = { status: 'valid' | 'rejected' | 'duplicate'; reason?: string; ref: string | null; payload: object };

async function validateReservations(tx: Tx, ctx: Ctx, propertyId: string, businessDate: string, rows: Array<Record<string, string>>, connectionId: string | undefined): Promise<Validated[]> {
  const types = await tx
    .select({ code: schema.roomTypes.code, maxOccupancy: schema.roomTypes.maxOccupancy, productId: schema.sellableProducts.id })
    .from(schema.roomTypes)
    .innerJoin(schema.sellableProducts, and(eq(schema.sellableProducts.roomTypeId, schema.roomTypes.id), eq(schema.sellableProducts.kind, 'room_type')))
    .where(eq(schema.roomTypes.propertyId, propertyId));
  const plans = await tx.select({ id: schema.ratePlans.id, code: schema.ratePlans.code }).from(schema.ratePlans).where(eq(schema.ratePlans.propertyId, propertyId));
  const rules = await loadTaxRules(tx, ctx, propertyId);
  const seen = new Set<string>();
  const done = new Set((await tx.select({ ref: schema.importRows.externalRef }).from(schema.importRows).where(and(eq(schema.importRows.propertyId, propertyId), eq(schema.importRows.status, 'imported')))).map((r) => r.ref));
  const channelRefs = connectionId
    ? new Set((await tx.select({ ref: schema.reservations.externalRef }).from(schema.reservations).where(eq(schema.reservations.connectionId, connectionId))).map((r) => r.ref))
    : new Set<string | null>();

  return rows.map((row): Validated => {
    const ref = row.external_ref ?? '';
    const reject = (reason: string): Validated => ({ status: 'rejected', reason, ref: ref || null, payload: row });
    if (!ref) return reject('Every row needs a reference from the old system, so a replay cannot duplicate it');
    if (seen.has(ref)) return { status: 'duplicate', reason: 'This reference appears earlier in the file', ref, payload: row };
    seen.add(ref);
    if (done.has(storedRef('reservations', ref))) return { status: 'duplicate', reason: 'Already imported', ref, payload: row };
    if (channelRefs.has(ref)) return { status: 'duplicate', reason: 'Already received from this channel', ref, payload: row };
    if (!row.guest_name) return reject('The guest name is missing');
    const type = types.find((t) => t.code === row.room_type);
    if (!type) return reject(`Room type "${row.room_type}" is not set up here. Add or map it, then import again.`);
    const plan = plans.find((p) => p.code === row.rate_plan);
    if (!plan) return reject(`Rate plan "${row.rate_plan}" is not set up here`);
    const checkIn = row.check_in ?? '';
    const checkOut = row.check_out ?? '';
    if (!validDate(checkIn) || !validDate(checkOut)) return reject('Dates must be written as YYYY-MM-DD');
    if (checkOut <= checkIn) return reject('Check-out must be after check-in');
    if (checkOut <= businessDate) return reject(`This stay is already over. It ended on ${checkOut} and the open business date is ${businessDate}.`);
    const adults = Number(row.adults);
    const children = Number(row.children || '0');
    if (!Number.isInteger(adults) || adults < 1 || !Number.isInteger(children) || children < 0) return reject('Adults must be at least 1, and children a whole number');
    if (adults + children > type.maxOccupancy) return reject(`This room type sleeps at most ${type.maxOccupancy} guests`);
    const nightlyMinor = amountToMinor(row.nightly_net ?? '');
    if (!nightlyMinor || nightlyMinor <= 0) return reject('The nightly rate before tax must be a positive amount');
    const source = connectionId ? 'ota' : SOURCES.has(row.source ?? '') ? (row.source as BookingSource) : 'other';
    // A stay under way at cutover: earlier nights were charged in the old system, so only the rest belong here.
    const startsHere = checkIn < businessDate ? businessDate : checkIn;
    const nights = eachNight(startsHere, checkOut);
    const untaxed = nights.find((n) => !selectTaxRule(rules, 'room', n, nightlyMinor));
    if (untaxed) return reject(`No tax rule is configured for room charges on ${untaxed}`);
    const payload: ReservationPayload = {
      ref,
      guest: { fullName: row.guest_name, phone: row.phone || undefined, email: row.email || undefined },
      productId: type.productId,
      ratePlanId: plan.id,
      checkIn: startsHere,
      originalCheckIn: checkIn,
      checkOut,
      adults,
      children,
      nightlyMinor,
      source,
      connectionId,
      note: startsHere !== checkIn ? `Stay began on ${checkIn}. Earlier nights stay in the old system; nights from ${startsHere} are billed here.` : undefined,
      amountMinor: nightlyMinor * nights.length,
      label: `${row.guest_name}, ${startsHere} to ${checkOut}`,
    };
    return { status: 'valid', ref, payload };
  });
}

async function validateBalances(tx: Tx, propertyId: string, rows: Array<Record<string, string>>): Promise<Validated[]> {
  const seen = new Set<string>();
  const done = new Set((await tx.select({ ref: schema.importRows.externalRef }).from(schema.importRows).where(and(eq(schema.importRows.propertyId, propertyId), eq(schema.importRows.status, 'imported')))).map((r) => r.ref));
  return rows.map((row): Validated => {
    const ref = row.external_ref ?? '';
    const reject = (reason: string): Validated => ({ status: 'rejected', reason, ref: ref || null, payload: row });
    if (!ref) return reject('Every row needs a reference from the old system, so a replay cannot duplicate it');
    if (seen.has(ref)) return { status: 'duplicate', reason: 'This reference appears earlier in the file', ref, payload: row };
    seen.add(ref);
    if (done.has(storedRef('opening_balances', ref))) return { status: 'duplicate', reason: 'Already imported', ref, payload: row };
    if (!row.payer_name) return reject('Say who owes this');
    if (!['guest', 'company', 'agent'].includes(row.payer_type ?? '')) return reject('Payer type must be guest, company or agent');
    const amountMinor = amountToMinor(row.amount ?? '');
    if (amountMinor === null || amountMinor === 0) return reject('Enter the amount owed');
    if (amountMinor < 0) return reject('This looks like a credit. Enter credits as a payment after go-live, so they can be applied or refunded.');
    const payload: BalancePayload = { ref, payerName: row.payer_name, payerType: row.payer_type as BalancePayload['payerType'], reference: row.reference ?? ref, amountMinor, label: row.payer_name };
    return { status: 'valid', ref, payload };
  });
}

/** Checks a whole file and saves the result. Nothing outside the import tables changes until it is committed. */
export async function previewImport(ctx: Ctx, input: { propertyId: string; kind: ImportKind; csv: string; connectionId?: string }): Promise<ImportPreview> {
  const parsed = parseCsv(input.csv);
  if (!parsed.length) throw invalid('empty_file', 'This file has no rows');
  if (parsed.length > MAX_ROWS) throw invalid('too_many_rows', `Import at most ${MAX_ROWS} rows at a time`);
  const missing = COLUMNS[input.kind].filter((c) => !(c in (parsed[0] as object)));
  if (missing.length) throw invalid('missing_columns', `This file is missing the column${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`);

  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    if (!state) throw notFound('Property');
    if (input.connectionId) {
      const [connection] = await tx.select({ id: schema.channelConnections.id }).from(schema.channelConnections).where(and(eq(schema.channelConnections.id, input.connectionId), eq(schema.channelConnections.propertyId, input.propertyId)));
      if (!connection) throw notFound('Connection');
    }
    const validated = input.kind === 'reservations' ? await validateReservations(tx, ctx, input.propertyId, state.businessDate, parsed, input.connectionId) : await validateBalances(tx, input.propertyId, parsed);
    const amountOf = (v: Validated) => (v.status === 'valid' ? (v.payload as { amountMinor: number }).amountMinor : 0);
    const summary: ImportSummary = {
      total: validated.length,
      valid: validated.filter((v) => v.status === 'valid').length,
      rejected: validated.filter((v) => v.status === 'rejected').length,
      duplicate: validated.filter((v) => v.status === 'duplicate').length,
      totalMinor: validated.reduce((s, v) => s + amountOf(v), 0),
    };
    const [batch] = await tx
      .insert(schema.importBatches)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, kind: input.kind, status: 'previewed', fileHash: createHash('sha256').update(input.csv).digest('hex'), summary, createdBy: ctx.actor })
      .returning({ id: schema.importBatches.id });
    const batchId = batch?.id as string;
    await tx.insert(schema.importRows).values(
      validated.map((v, i) => ({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        batchId,
        rowNumber: i + 1,
        // Only a row that goes on to import needs the replay-guarded reference. The plain one travels in the payload.
        externalRef: v.ref ? storedRef(input.kind, v.ref) : null,
        status: v.status,
        reason: v.reason,
        payload: { ...v.payload, ref: v.ref },
      })),
    );
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'import.preview', entityType: 'import_batch', entityId: batchId, summary: { kind: input.kind, ...summary } });
    return { batchId, kind: input.kind, status: 'previewed' as const, summary, rows: validated.map((v, i) => toView(i + 1, v.status, v.reason ?? null, v.ref, v.payload)) };
  });
}

function toView(rowNumber: number, status: ImportRowView['status'], reason: string | null, ref: string | null, payload: unknown): ImportRowView {
  const p = payload as { amountMinor?: number; label?: string; note?: string; guest_name?: string; payer_name?: string };
  return { rowNumber, externalRef: ref, status, reason, note: p.note ?? null, amountMinor: p.amountMinor ?? 0, label: p.label ?? p.guest_name ?? p.payer_name ?? '' };
}

async function importReservationRow(tx: Tx, ctx: Ctx, propertyId: string, rowId: string, p: ReservationPayload): Promise<{ resultId: string; exception: boolean }> {
  const rules: TaxRule[] = await loadTaxRules(tx, ctx, propertyId);
  const nights: PricedNight[] = eachNight(p.checkIn, p.checkOut).map((stayDate) => {
    const rule = selectTaxRule(rules, 'room', stayDate, p.nightlyMinor);
    if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for room charges on ${stayDate}`);
    const tax = computeTax(p.nightlyMinor, rule);
    return { stayDate, baseMinor: p.nightlyMinor, supplementMinor: 0, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, tax };
  });
  const base = {
    propertyId,
    source: p.source,
    guest: p.guest,
    payerType: p.connectionId ? ('ota' as const) : ('guest' as const),
    externalRef: p.ref,
    connectionId: p.connectionId,
    // Any later message from the channel is newer than what the old system knew.
    sourceRevision: p.connectionId ? 0 : undefined,
    notes: p.note ?? 'Imported from the previous system',
    idempotencyKey: `import:${rowId}`,
    items: [{ productId: p.productId, ratePlanId: p.ratePlanId, checkIn: p.checkIn, checkOut: p.checkOut, adults: p.adults, children: p.children }],
  };
  try {
    const created = await tx.transaction((sp) => createReservationTx(sp, ctx, base, { pricedNights: nights, existingCommitment: true }));
    return { resultId: created.reservationId, exception: false };
  } catch (err) {
    if (!(err instanceof DomainError) || err.code !== 'inventory_conflict') throw err;
    // A booking the old system confirmed is still a commitment. It is kept and shown to a person, never dropped.
    const created = await createReservationTx(tx, ctx, base, { allocateInventory: false, pricedNights: nights, allocationStatus: 'unallocated' });
    const perNightFull = (err.details as { perNightFull?: boolean } | undefined)?.perNightFull ?? true;
    await openException(tx, ctx, { propertyId, reservationId: created.reservationId, itemId: created.itemIds[0], kind: perNightFull ? 'oversale' : 'fragmentation', detail: { externalRef: p.ref, checkIn: p.checkIn, checkOut: p.checkOut, guest: p.guest.fullName, imported: true } });
    return { resultId: created.reservationId, exception: true };
  }
}

/** An opening balance is owed money with a real bill behind it, so it ages and can be collected like any other. */
async function importBalanceRow(tx: Tx, ctx: Ctx, propertyId: string, rowId: string, p: BalancePayload, businessDate: string): Promise<string> {
  let companyId: string | undefined;
  if (p.payerType !== 'guest') {
    const kind = p.payerType === 'agent' ? 'agent' : 'company';
    const [found] = await tx.select({ id: schema.companies.id }).from(schema.companies).where(and(eq(schema.companies.name, p.payerName), eq(schema.companies.kind, kind)));
    companyId = found?.id ?? (await tx.insert(schema.companies).values({ tenantId: ctx.tenantId, name: p.payerName, kind }).returning({ id: schema.companies.id }))[0]?.id;
  }
  const [guest] = await tx.insert(schema.guests).values({ tenantId: ctx.tenantId, fullName: p.payerName }).returning({ id: schema.guests.id });
  const currency = await currencyOf(tx, propertyId);
  const [reservation] = await tx
    .insert(schema.reservations)
    .values({
      tenantId: ctx.tenantId,
      propertyId,
      code: `OB-${rowId.slice(0, 8).toUpperCase()}`,
      status: 'checked_out',
      allocationStatus: 'allocated',
      source: 'other',
      externalRef: p.ref,
      guestId: guest?.id as string,
      payerType: p.payerType,
      companyId,
      notes: `Opening balance from the previous system, reference ${p.reference}`,
      currency,
      bookedAt: ctx.clock.now(),
      bookedBusinessDate: businessDate,
      bookedTotalMinor: p.amountMinor,
      createdBy: ctx.actor,
    })
    .returning({ id: schema.reservations.id });
  const [folio] = await tx.insert(schema.folios).values({ tenantId: ctx.tenantId, propertyId, reservationId: reservation?.id as string, payerType: p.payerType, companyId, label: 'Opening balance' }).returning();
  if (!folio) throw notFound('Folio');
  const tax = computeTax(p.amountMinor, { id: 'opening-balance', category: 'opening', effectiveFrom: '0000-01-01', effectiveTo: null, inclusive: false, minRateMinor: 0, maxRateMinor: null, components: [] });
  await postChargeTx(tx, ctx, { folio, chargeKey: `opening:${rowId}`, kind: 'opening', description: `Opening balance, reference ${p.reference}`, serviceDate: businessDate, businessDate, tax, revenueAccount: OPENING_EQUITY });
  await recordCloseInput(tx, ctx, { propertyId, businessDate, sourceType: 'import_row', sourceId: rowId });
  return reservation?.id as string;
}

export interface CommitResult {
  status: 'previewed' | 'committed';
  imported: number;
  exceptions: number;
  remaining: number;
}

/**
 * Each row commits on its own, so an interruption loses nothing and running it again carries on from where it stopped.
 * Opening balances wait until their total matches the figure someone approved from the old system.
 */
export async function commitImport(ctx: Ctx, input: { batchId: string; approvedControlTotalMinor?: number; limit?: number }): Promise<CommitResult> {
  const batch = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.select().from(schema.importBatches).where(eq(schema.importBatches.id, input.batchId));
    return row;
  });
  if (!batch) throw notFound('Import');
  const counts = () =>
    withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const [c] = rowsOf<{ imported: number; valid: number; exceptions: number; total: number }>(
        await tx.execute(sql`SELECT count(*) FILTER (WHERE status = 'imported') AS imported, count(*) FILTER (WHERE status = 'valid') AS valid,
            count(*) FILTER (WHERE status = 'imported' AND reason IS NOT NULL) AS exceptions,
            COALESCE(SUM((payload->>'amountMinor')::bigint) FILTER (WHERE status IN ('valid', 'imported')), 0) AS total
          FROM import_rows WHERE tenant_id = ${ctx.tenantId}::uuid AND batch_id = ${batch.id}::uuid`),
      );
      return c as { imported: number; valid: number; exceptions: number; total: number };
    });

  const before = await counts();
  if (batch.kind === 'opening_balances' && before.valid > 0) {
    if (input.approvedControlTotalMinor === undefined) throw invalid('control_total_required', 'Enter the total approved from the old system before importing balances');
    if (input.approvedControlTotalMinor !== before.total) throw conflict('control_total_mismatch', 'The file does not add up to the approved total. Nothing was imported.', { fileMinor: before.total, approvedMinor: input.approvedControlTotalMinor });
  }

  const pending = await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .select({ id: schema.importRows.id })
      .from(schema.importRows)
      .where(and(eq(schema.importRows.batchId, batch.id), eq(schema.importRows.status, 'valid')))
      .orderBy(asc(schema.importRows.rowNumber))
      .limit(input.limit ?? MAX_ROWS),
  );

  for (const { id } of pending) {
    try {
      await withTenant(ctx.db, ctx.tenantId, async (tx) => {
        const { businessDate } = await closeFence(tx, ctx, batch.propertyId);
        const [row] = await tx.select().from(schema.importRows).where(and(eq(schema.importRows.id, id), eq(schema.importRows.status, 'valid'))).for('update');
        if (!row) return;
        if (batch.kind === 'reservations') {
          const { resultId, exception } = await importReservationRow(tx, ctx, batch.propertyId, row.id, row.payload as ReservationPayload);
          await tx.update(schema.importRows).set({ status: 'imported', resultId, reason: exception ? 'No room was available. Kept as an allocation exception.' : null }).where(eq(schema.importRows.id, row.id));
        } else {
          const resultId = await importBalanceRow(tx, ctx, batch.propertyId, row.id, row.payload as BalancePayload, businessDate);
          await tx.update(schema.importRows).set({ status: 'imported', resultId }).where(eq(schema.importRows.id, row.id));
        }
      });
    } catch (err) {
      // Another batch imported this reference first. The guard held, so this row has nothing left to do.
      if (isUniqueViolation(err, 'import_rows_imported_uq')) {
        await withTenant(ctx.db, ctx.tenantId, (tx) => tx.update(schema.importRows).set({ status: 'duplicate', reason: 'Already imported by another file' }).where(eq(schema.importRows.id, id)));
      } else if (err instanceof DomainError) {
        await withTenant(ctx.db, ctx.tenantId, (tx) => tx.update(schema.importRows).set({ status: 'rejected', reason: err.message }).where(eq(schema.importRows.id, id)));
      } else {
        throw err;
      }
    }
  }

  const after = await counts();
  const status = after.valid === 0 ? ('committed' as const) : ('previewed' as const);
  if (status === 'committed' && batch.status !== 'committed') {
    await withTenant(ctx.db, ctx.tenantId, async (tx) => {
      await tx.update(schema.importBatches).set({ status, committedAt: ctx.clock.now() }).where(eq(schema.importBatches.id, batch.id));
      await audit(tx, ctx, { propertyId: batch.propertyId, action: 'import.commit', entityType: 'import_batch', entityId: batch.id, summary: { kind: batch.kind, imported: after.imported, exceptions: after.exceptions, totalMinor: after.total } });
    });
  }
  return { status, imported: after.imported, exceptions: after.exceptions, remaining: after.valid };
}

export async function getImport(ctx: Ctx, batchId: string): Promise<ImportPreview & { fileHash: string }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [batch] = await tx.select().from(schema.importBatches).where(eq(schema.importBatches.id, batchId));
    if (!batch) throw notFound('Import');
    const rows = await tx.select().from(schema.importRows).where(eq(schema.importRows.batchId, batch.id)).orderBy(asc(schema.importRows.rowNumber));
    return {
      batchId: batch.id,
      kind: batch.kind,
      status: batch.status,
      fileHash: batch.fileHash,
      summary: batch.summary as ImportSummary,
      rows: rows.map((r) => toView(r.rowNumber, r.status, r.reason, (r.payload as { ref?: string | null }).ref ?? null, r.payload)),
    };
  });
}

export async function listImports(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .select({ id: schema.importBatches.id, kind: schema.importBatches.kind, status: schema.importBatches.status, summary: schema.importBatches.summary, createdAt: schema.importBatches.createdAt, committedAt: schema.importBatches.committedAt })
      .from(schema.importBatches)
      .where(eq(schema.importBatches.propertyId, propertyId))
      .orderBy(sql`${schema.importBatches.createdAt} DESC`)
      .limit(50),
  );
}
