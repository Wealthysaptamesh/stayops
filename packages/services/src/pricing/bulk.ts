import { schema, withTenant } from '@stayops/db';
import { applyBulkOperation, dayOfWeek, diffDays, roundHalfUpDiv, type BulkOperation } from '@stayops/domain';
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { arrayParam, audit, emit, hashRequest, idempotent, rowsOf } from '../support';

const PREVIEW_TTL_MINUTES = 30;
const MAX_BATCH_DAYS = 366;
const MAX_BATCH_CELLS = 40_000;
const PREVIEW_CELL_LIMIT = 1_000;

export interface BulkScope {
  roomTypeIds?: string[];
  ratePlanIds?: string[];
  from: string;
  to: string;
  weekdays?: number[];
  minOccupancyBp?: number;
  maxOccupancyBp?: number;
}

export interface PreviewCell {
  rateDayId: string;
  roomTypeId: string;
  ratePlanId: string;
  stayDate: string;
  beforeMinor: number;
  afterMinor: number;
  clamped: 'floor' | 'ceiling' | null;
}

export interface BulkPreview {
  batchId: string;
  expiresAt: Date;
  summary: {
    selected: number;
    willChange: number;
    noChange: number;
    excludedLocked: number;
    excludedProtected: number;
    excludedInvalid: number;
    clampedFloor: number;
    clampedCeiling: number;
    estimatedPublicationCells: number;
  };
  cells: PreviewCell[];
  excluded: Array<{ stayDate: string; roomTypeId: string; ratePlanId: string; reason: string }>;
  truncated: boolean;
}

export async function previewBulkRates(ctx: Ctx, input: { propertyId: string; scope: BulkScope; operation: BulkOperation }): Promise<BulkPreview> {
  const { scope, operation } = input;
  const days = diffDays(scope.from, scope.to);
  if (days <= 0) throw invalid('invalid_dates', 'The end date must be after the start date');
  if (days > MAX_BATCH_DAYS) throw invalid('batch_too_large', `Choose at most ${MAX_BATCH_DAYS} days in one batch`);

  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const cells = rowsOf<{ id: string; room_type_id: string; rate_plan_id: string; stay_date: string; amount_minor: number; locked: boolean; version: number; protected: boolean; floor_minor: number | null; ceiling_minor: number | null; occupied: number; capacity: number }>(
      await tx.execute(sql`
        SELECT d.id, d.room_type_id, d.rate_plan_id, d.stay_date, d.amount_minor, d.locked, d.version, p.protected,
               g.floor_minor, g.ceiling_minor,
               COALESCE(i.committed + i.holds, 0) AS occupied,
               COALESCE(i.capacity - i.out_of_order, (SELECT count(*) FROM rooms r WHERE r.tenant_id = d.tenant_id AND r.room_type_id = d.room_type_id AND r.active)) AS capacity
        FROM rate_days d
        JOIN rate_plans p ON p.tenant_id = d.tenant_id AND p.id = d.rate_plan_id
        LEFT JOIN rate_guardrails g ON g.tenant_id = d.tenant_id AND g.room_type_id = d.room_type_id AND g.rate_plan_id = d.rate_plan_id
        LEFT JOIN inventory_days i ON i.tenant_id = d.tenant_id AND i.property_id = d.property_id AND i.room_type_id = d.room_type_id AND i.stay_date = d.stay_date
        WHERE d.tenant_id = ${ctx.tenantId}::uuid AND d.property_id = ${input.propertyId}::uuid
          AND d.stay_date >= ${scope.from}::date AND d.stay_date < ${scope.to}::date
          ${scope.roomTypeIds?.length ? sql`AND d.room_type_id = ANY(${arrayParam(scope.roomTypeIds)}::uuid[])` : sql``}
          ${scope.ratePlanIds?.length ? sql`AND d.rate_plan_id = ANY(${arrayParam(scope.ratePlanIds)}::uuid[])` : sql``}
        ORDER BY d.room_type_id, d.rate_plan_id, d.stay_date`),
    );
    const selected = cells.filter((c) => {
      if (scope.weekdays?.length && !scope.weekdays.includes(dayOfWeek(c.stay_date))) return false;
      if (scope.minOccupancyBp === undefined && scope.maxOccupancyBp === undefined) return true;
      const occupancy = c.capacity > 0 ? roundHalfUpDiv(c.occupied * 10_000, c.capacity) : 0;
      return occupancy >= (scope.minOccupancyBp ?? 0) && occupancy <= (scope.maxOccupancyBp ?? 10_000);
    });
    if (selected.length > MAX_BATCH_CELLS) throw invalid('batch_too_large', `This selection has ${selected.length} prices. Split it into batches of ${MAX_BATCH_CELLS}.`);

    const expiresAt = new Date(ctx.clock.now().getTime() + PREVIEW_TTL_MINUTES * 60_000);
    const [batch] = await tx
      .insert(schema.bulkBatches)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, status: 'previewed', operation, scope, scopeHash: hashRequest({ scope, operation }), createdBy: ctx.actor, expiresAt })
      .returning({ id: schema.bulkBatches.id });
    const batchId = batch?.id as string;

    const preview: PreviewCell[] = [];
    const excluded: BulkPreview['excluded'] = [];
    const summary = { selected: selected.length, willChange: 0, noChange: 0, excludedLocked: 0, excludedProtected: 0, excludedInvalid: 0, clampedFloor: 0, clampedCeiling: 0, estimatedPublicationCells: 0 };
    const rows: Array<typeof schema.bulkCellChanges.$inferInsert> = [];
    for (const c of selected) {
      let excludedReason: string | null = null;
      let clamped: 'floor' | 'ceiling' | null = null;
      let after = c.amount_minor;
      if (c.protected) {
        excludedReason = 'protected_rate_plan';
        summary.excludedProtected++;
      } else if (c.locked) {
        excludedReason = 'locked_date';
        summary.excludedLocked++;
      } else {
        after = applyBulkOperation(c.amount_minor, operation);
        if (c.floor_minor !== null && after < c.floor_minor) {
          after = c.floor_minor;
          clamped = 'floor';
          summary.clampedFloor++;
        } else if (c.ceiling_minor !== null && after > c.ceiling_minor) {
          after = c.ceiling_minor;
          clamped = 'ceiling';
          summary.clampedCeiling++;
        }
        if (after <= 0) {
          excludedReason = 'non_positive_price';
          summary.excludedInvalid++;
        }
      }
      rows.push({ tenantId: ctx.tenantId, batchId, rateDayId: c.id, roomTypeId: c.room_type_id, ratePlanId: c.rate_plan_id, stayDate: c.stay_date, beforeMinor: c.amount_minor, afterMinor: excludedReason ? c.amount_minor : after, baselineVersion: c.version, excludedReason, clamped });
      if (excludedReason) {
        excluded.push({ stayDate: c.stay_date, roomTypeId: c.room_type_id, ratePlanId: c.rate_plan_id, reason: excludedReason });
      } else if (after === c.amount_minor) {
        summary.noChange++;
      } else {
        summary.willChange++;
        if (preview.length < PREVIEW_CELL_LIMIT) preview.push({ rateDayId: c.id, roomTypeId: c.room_type_id, ratePlanId: c.rate_plan_id, stayDate: c.stay_date, beforeMinor: c.amount_minor, afterMinor: after, clamped });
      }
    }
    summary.estimatedPublicationCells = summary.willChange;
    for (let i = 0; i < rows.length; i += 2_000) await tx.insert(schema.bulkCellChanges).values(rows.slice(i, i + 2_000));
    return { batchId, expiresAt, summary, cells: preview, excluded: excluded.slice(0, PREVIEW_CELL_LIMIT), truncated: summary.willChange > preview.length };
  });
}

type CommitOutcome = { batchId: string; applied: number; stale?: false } | { stale: true };

/** Applies exactly what was previewed or nothing at all. Committing a committed batch changes nothing. */
export async function commitBulkRates(ctx: Ctx, input: { batchId: string; idempotencyKey: string }): Promise<{ batchId: string; applied: number }> {
  const outcome = await withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent<CommitOutcome>(tx, ctx, 'pricing.commit', input.idempotencyKey, { batchId: input.batchId }, async () => {
      const [batch] = await tx.select().from(schema.bulkBatches).where(eq(schema.bulkBatches.id, input.batchId)).for('update');
      if (!batch) throw notFound('Batch');
      const cells = await tx.select().from(schema.bulkCellChanges).where(eq(schema.bulkCellChanges.batchId, batch.id));
      const changing = cells.filter((c) => !c.excludedReason && c.afterMinor !== c.beforeMinor);
      if (batch.status === 'committed') return { batchId: batch.id, applied: changing.length };
      if (batch.status === 'expired') return { stale: true };
      if (batch.status !== 'previewed') throw invalid('invalid_state', `A ${batch.status} batch cannot be committed`);
      if (batch.expiresAt <= ctx.clock.now()) throw conflict('preview_expired', 'This preview has expired. Generate a new one.');

      const ids = cells.map((c) => c.rateDayId);
      const current = ids.length
        ? rowsOf<{ id: string; version: number }>(
            await tx.execute(sql`SELECT id, version FROM rate_days WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ANY(${arrayParam(ids)}::uuid[]) ORDER BY id FOR UPDATE`),
          )
        : [];
      const versions = new Map(current.map((c) => [c.id, c.version]));
      if (cells.some((c) => versions.get(c.rateDayId) !== c.baselineVersion)) {
        // Persisted despite the failed commit, so a later attempt also sees it as stale.
        await tx.update(schema.bulkBatches).set({ status: 'expired' }).where(eq(schema.bulkBatches.id, batch.id));
        return { stale: true };
      }

      if (changing.length) {
        await tx.execute(sql`
          UPDATE rate_days d SET amount_minor = v.after_minor, version = d.version + 1, updated_at = ${ctx.clock.now()}, last_batch_id = ${batch.id}::uuid
          FROM (SELECT rate_day_id, after_minor FROM bulk_cell_changes WHERE tenant_id = ${ctx.tenantId}::uuid AND batch_id = ${batch.id}::uuid
                AND excluded_reason IS NULL AND after_minor <> before_minor) v
          WHERE d.tenant_id = ${ctx.tenantId}::uuid AND d.id = v.rate_day_id`);
        await tx.execute(sql`
          UPDATE bulk_cell_changes c SET applied_version = c.baseline_version + 1
          WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.batch_id = ${batch.id}::uuid AND c.excluded_reason IS NULL AND c.after_minor <> c.before_minor`);
      }
      await tx.update(schema.bulkBatches).set({ status: 'committed', committedAt: ctx.clock.now(), committedBy: ctx.actor }).where(eq(schema.bulkBatches.id, batch.id));
      const dates = changing.map((c) => c.stayDate).sort();
      await emit(tx, ctx, { propertyId: batch.propertyId, type: 'pricing.batch.committed', aggregateId: batch.id, payload: { from: dates[0], to: dates.at(-1), cells: changing.length } });
      await audit(tx, ctx, { propertyId: batch.propertyId, action: 'pricing.commit', entityType: 'bulk_batch', entityId: batch.id, summary: { cells: changing.length, operation: batch.operation } });
      return { batchId: batch.id, applied: changing.length };
    }),
  );
  if (outcome.stale) throw conflict('stale_preview', 'Prices changed after this preview. Generate a new preview to continue.');
  return outcome;
}

/** Undo is a new guarded batch. Cells edited since the commit keep their newer price and are reported. */
export async function rollbackBulkRates(ctx: Ctx, input: { batchId: string; idempotencyKey: string }) {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'pricing.rollback', input.idempotencyKey, { batchId: input.batchId }, async () => {
      const [batch] = await tx.select().from(schema.bulkBatches).where(eq(schema.bulkBatches.id, input.batchId)).for('update');
      if (!batch) throw notFound('Batch');
      if (batch.status !== 'committed') throw invalid('invalid_state', 'Only a committed batch can be undone');
      const cells = (await tx.select().from(schema.bulkCellChanges).where(eq(schema.bulkCellChanges.batchId, batch.id))).filter((c) => c.appliedVersion !== null);
      const ids = cells.map((c) => c.rateDayId);
      const current = ids.length
        ? rowsOf<{ id: string; version: number; amount_minor: number }>(
            await tx.execute(sql`SELECT id, version, amount_minor FROM rate_days WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ANY(${arrayParam(ids)}::uuid[]) ORDER BY id FOR UPDATE`),
          )
        : [];
      const byId = new Map(current.map((c) => [c.id, c]));
      const [rollback] = await tx
        .insert(schema.bulkBatches)
        .values({ tenantId: ctx.tenantId, propertyId: batch.propertyId, status: 'committed', operation: { type: 'rollback' }, scope: batch.scope, scopeHash: batch.scopeHash, rollbackOf: batch.id, createdBy: ctx.actor, expiresAt: ctx.clock.now(), committedAt: ctx.clock.now(), committedBy: ctx.actor })
        .returning({ id: schema.bulkBatches.id });
      const conflicts: Array<{ stayDate: string; roomTypeId: string; ratePlanId: string; currentMinor: number }> = [];
      let restored = 0;
      for (const cell of cells) {
        const live = byId.get(cell.rateDayId);
        if (live?.version !== cell.appliedVersion) {
          conflicts.push({ stayDate: cell.stayDate, roomTypeId: cell.roomTypeId, ratePlanId: cell.ratePlanId, currentMinor: live?.amount_minor ?? 0 });
          continue;
        }
        await tx
          .update(schema.rateDays)
          .set({ amountMinor: cell.beforeMinor, version: sql`${schema.rateDays.version} + 1`, updatedAt: ctx.clock.now(), lastBatchId: rollback?.id })
          .where(eq(schema.rateDays.id, cell.rateDayId));
        restored++;
      }
      conflicts.sort((a, b) => a.stayDate.localeCompare(b.stayDate));
      await tx.update(schema.bulkBatches).set({ status: 'rolled_back' }).where(eq(schema.bulkBatches.id, batch.id));
      const dates = cells.map((c) => c.stayDate).sort();
      await emit(tx, ctx, { propertyId: batch.propertyId, type: 'pricing.batch.committed', aggregateId: rollback?.id as string, payload: { from: dates[0], to: dates.at(-1), cells: restored, rollbackOf: batch.id } });
      await audit(tx, ctx, { propertyId: batch.propertyId, action: 'pricing.rollback', entityType: 'bulk_batch', entityId: batch.id, summary: { restored, conflicts: conflicts.length } });
      return { rollbackBatchId: rollback?.id as string, restored, conflicts };
    }),
  );
}

export interface RateCell {
  id: string;
  roomTypeId: string;
  ratePlanId: string;
  stayDate: string;
  amountMinor: number;
  locked: boolean;
  version: number;
}

export async function getRateGrid(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<RateCell[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(schema.rateDays)
      .where(and(eq(schema.rateDays.propertyId, input.propertyId), gte(schema.rateDays.stayDate, input.from), lt(schema.rateDays.stayDate, input.to)))
      .orderBy(asc(schema.rateDays.stayDate));
    return rows.map((r) => ({ id: r.id, roomTypeId: r.roomTypeId, ratePlanId: r.ratePlanId, stayDate: r.stayDate, amountMinor: r.amountMinor, locked: r.locked, version: r.version }));
  });
}

export async function setRateCell(ctx: Ctx, input: { rateDayId: string; expectedVersion: number; amountMinor: number }): Promise<RateCell> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw invalid('invalid_amount', 'Price must be a positive whole number of paise');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [cell] = await tx.select().from(schema.rateDays).where(eq(schema.rateDays.id, input.rateDayId)).for('update');
    if (!cell) throw notFound('Rate');
    if (cell.version !== input.expectedVersion) throw conflict('version_conflict', 'This price was changed by someone else. Reload to see the latest.');
    const [guard] = await tx.select().from(schema.rateGuardrails).where(and(eq(schema.rateGuardrails.roomTypeId, cell.roomTypeId), eq(schema.rateGuardrails.ratePlanId, cell.ratePlanId)));
    if (guard && input.amountMinor < guard.floorMinor) throw invalid('below_floor', 'This price is below the approved floor. Changing the floor needs its own approval.');
    if (guard && input.amountMinor > guard.ceilingMinor) throw invalid('above_ceiling', 'This price is above the approved ceiling');
    const [updated] = await tx
      .update(schema.rateDays)
      .set({ amountMinor: input.amountMinor, version: sql`${schema.rateDays.version} + 1`, updatedAt: ctx.clock.now() })
      .where(eq(schema.rateDays.id, cell.id))
      .returning();
    await emit(tx, ctx, { propertyId: cell.propertyId, type: 'pricing.batch.committed', aggregateId: cell.id, payload: { from: cell.stayDate, to: cell.stayDate, cells: 1 } });
    await audit(tx, ctx, { propertyId: cell.propertyId, action: 'pricing.set', entityType: 'rate_day', entityId: cell.id, summary: { before: cell.amountMinor, after: input.amountMinor, stayDate: cell.stayDate } });
    const u = updated as typeof schema.rateDays.$inferSelect;
    return { id: u.id, roomTypeId: u.roomTypeId, ratePlanId: u.ratePlanId, stayDate: u.stayDate, amountMinor: u.amountMinor, locked: u.locked, version: u.version };
  });
}

export async function lockRateCell(ctx: Ctx, input: { rateDayId: string; locked: boolean }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [cell] = await tx
      .update(schema.rateDays)
      .set({ locked: input.locked, version: sql`${schema.rateDays.version} + 1` })
      .where(eq(schema.rateDays.id, input.rateDayId))
      .returning();
    if (!cell) throw notFound('Rate');
    await audit(tx, ctx, { propertyId: cell.propertyId, action: input.locked ? 'pricing.lock' : 'pricing.unlock', entityType: 'rate_day', entityId: cell.id, summary: { stayDate: cell.stayDate } });
  });
}

export async function setGuardrail(ctx: Ctx, input: { propertyId: string; roomTypeId: string; ratePlanId: string; floorMinor: number; ceilingMinor: number }): Promise<void> {
  if (input.floorMinor > input.ceilingMinor) throw invalid('contradictory_bounds', 'The floor cannot be above the ceiling');
  const { propertyId, ...values } = input;
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [type] = await tx.select({ id: schema.roomTypes.id }).from(schema.roomTypes).where(and(eq(schema.roomTypes.id, input.roomTypeId), eq(schema.roomTypes.propertyId, propertyId)));
    if (!type) throw notFound('Room type');
    const [plan] = await tx.select({ id: schema.ratePlans.id }).from(schema.ratePlans).where(and(eq(schema.ratePlans.id, input.ratePlanId), eq(schema.ratePlans.propertyId, propertyId)));
    if (!plan) throw notFound('Rate plan');
    await tx
      .insert(schema.rateGuardrails)
      .values({ tenantId: ctx.tenantId, ...values })
      .onConflictDoUpdate({
        target: [schema.rateGuardrails.tenantId, schema.rateGuardrails.roomTypeId, schema.rateGuardrails.ratePlanId],
        set: { floorMinor: input.floorMinor, ceilingMinor: input.ceilingMinor },
      });
    await audit(tx, ctx, { propertyId, action: 'pricing.guardrail', entityType: 'rate_guardrail', entityId: `${input.roomTypeId}:${input.ratePlanId}`, summary: { floorMinor: input.floorMinor, ceilingMinor: input.ceilingMinor } });
  });
}
