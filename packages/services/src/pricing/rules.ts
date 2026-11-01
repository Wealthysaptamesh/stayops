import { schema, withTenant } from '@stayops/db';
import { computeRuleRate, roundHalfUpDiv, type RuleConfig, type RuleReason } from '@stayops/domain';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { audit, emit, idempotent, rowsOf } from '../support';

const baseKey = (roomTypeId: string, ratePlanId: string) => `${roomTypeId}:${ratePlanId}`;

/**
 * Saves a versioned rule set. The base for each type and plan is captured here so recommendations always
 * start from a stable price rather than from a price a previous recommendation already adjusted.
 */
export async function saveRuleSet(ctx: Ctx, input: { propertyId: string; config: Omit<RuleConfig, 'baseRatesMinor'> & { baseRatesMinor?: Record<string, number> } }): Promise<{ version: number }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [latest] = await tx
      .select({ version: schema.pricingRuleSets.version })
      .from(schema.pricingRuleSets)
      .where(eq(schema.pricingRuleSets.propertyId, input.propertyId))
      .orderBy(desc(schema.pricingRuleSets.version))
      .limit(1);
    const version = (latest?.version ?? 0) + 1;
    const modal = rowsOf<{ room_type_id: string; rate_plan_id: string; amount_minor: number }>(
      await tx.execute(sql`
        SELECT DISTINCT ON (room_type_id, rate_plan_id) room_type_id, rate_plan_id, amount_minor
        FROM (SELECT room_type_id, rate_plan_id, amount_minor, count(*) AS n FROM rate_days
              WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${input.propertyId}::uuid
              GROUP BY room_type_id, rate_plan_id, amount_minor) x
        ORDER BY room_type_id, rate_plan_id, n DESC, amount_minor`),
    );
    const baseRatesMinor = { ...Object.fromEntries(modal.map((m) => [baseKey(m.room_type_id, m.rate_plan_id), m.amount_minor])), ...input.config.baseRatesMinor };
    await tx.update(schema.pricingRuleSets).set({ active: false }).where(eq(schema.pricingRuleSets.propertyId, input.propertyId));
    await tx.insert(schema.pricingRuleSets).values({ tenantId: ctx.tenantId, propertyId: input.propertyId, version, config: { ...input.config, baseRatesMinor }, createdBy: ctx.actor });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'pricing.rules.save', entityType: 'pricing_rule_set', entityId: String(version) });
    return { version };
  });
}

export async function addEventEntry(
  ctx: Ctx,
  input: { propertyId: string; name: string; location: string; fromDate: string; toDate: string; factorBp: number; source: string; synthetic?: boolean; verifiedBy?: string },
): Promise<{ id: string }> {
  if (input.toDate <= input.fromDate) throw invalid('invalid_dates', 'The end date must be after the start date');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.insert(schema.eventCalendarEntries).values({ tenantId: ctx.tenantId, ...input }).returning({ id: schema.eventCalendarEntries.id });
    return { id: row?.id as string };
  });
}

export async function listEventEntries(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.eventCalendarEntries).where(eq(schema.eventCalendarEntries.propertyId, propertyId)).orderBy(asc(schema.eventCalendarEntries.fromDate)));
}

/** Writes pending recommendations only. Nothing publishes or changes a price until someone approves it. */
export async function generateRecommendations(ctx: Ctx, input: { propertyId: string; from: string; to: string; ratePlanId: string; roomTypeIds?: string[] }): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [plan] = await tx.select().from(schema.ratePlans).where(eq(schema.ratePlans.id, input.ratePlanId));
    if (!plan) throw notFound('Rate plan');
    if (plan.protected) throw invalid('protected_rate_plan', `${plan.name} is a protected rate and is not repriced by rules`);
    const [ruleSet] = await tx
      .select()
      .from(schema.pricingRuleSets)
      .where(and(eq(schema.pricingRuleSets.propertyId, input.propertyId), eq(schema.pricingRuleSets.active, true)))
      .orderBy(desc(schema.pricingRuleSets.version))
      .limit(1);
    if (!ruleSet) throw invalid('no_rule_set', 'Set up pricing rules before generating recommendations');
    const config = ruleSet.config as RuleConfig;
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    const today = state?.businessDate as string;

    const cells = rowsOf<{ id: string; room_type_id: string; stay_date: string; amount_minor: number; locked: boolean; floor_minor: number | null; ceiling_minor: number | null; occupied: number; capacity: number }>(
      await tx.execute(sql`
        SELECT d.id, d.room_type_id, d.stay_date, d.amount_minor, d.locked, g.floor_minor, g.ceiling_minor,
               COALESCE(i.committed + i.holds, 0) AS occupied,
               COALESCE(i.capacity - i.out_of_order, (SELECT count(*) FROM rooms r WHERE r.tenant_id = d.tenant_id AND r.room_type_id = d.room_type_id AND r.active)) AS capacity
        FROM rate_days d
        LEFT JOIN rate_guardrails g ON g.tenant_id = d.tenant_id AND g.room_type_id = d.room_type_id AND g.rate_plan_id = d.rate_plan_id
        LEFT JOIN inventory_days i ON i.tenant_id = d.tenant_id AND i.property_id = d.property_id AND i.room_type_id = d.room_type_id AND i.stay_date = d.stay_date
        WHERE d.tenant_id = ${ctx.tenantId}::uuid AND d.property_id = ${input.propertyId}::uuid AND d.rate_plan_id = ${input.ratePlanId}::uuid
          AND d.stay_date >= ${input.from}::date AND d.stay_date < ${input.to}::date
          ${input.roomTypeIds?.length ? sql`AND d.room_type_id = ANY(${sql.param(input.roomTypeIds)}::uuid[])` : sql``}
        ORDER BY d.stay_date, d.room_type_id`),
    );
    const events = await tx
      .select()
      .from(schema.eventCalendarEntries)
      .where(and(eq(schema.eventCalendarEntries.propertyId, input.propertyId), sql`${schema.eventCalendarEntries.verifiedBy} IS NOT NULL`));

    await tx
      .update(schema.recommendations)
      .set({ status: 'superseded' })
      .where(and(eq(schema.recommendations.propertyId, input.propertyId), eq(schema.recommendations.status, 'pending'), eq(schema.recommendations.ratePlanId, input.ratePlanId), sql`${schema.recommendations.stayDate} >= ${input.from}::date AND ${schema.recommendations.stayDate} < ${input.to}::date`));

    let created = 0;
    for (const cell of cells) {
      if (cell.locked) continue;
      const occupancyBp = cell.capacity > 0 ? roundHalfUpDiv(cell.occupied * 10_000, cell.capacity) : 0;
      const dayEvents = events.filter((e) => e.fromDate <= cell.stay_date && cell.stay_date < e.toDate);
      const baseMinor = config.baseRatesMinor?.[baseKey(cell.room_type_id, input.ratePlanId)] ?? cell.amount_minor;
      const result = computeRuleRate({
        baseMinor,
        stayDate: cell.stay_date,
        today,
        occupancyBp,
        events: dayEvents.map((e) => ({ name: e.name, factorBp: e.factorBp })),
        config,
        floorMinor: cell.floor_minor ?? 0,
        ceilingMinor: cell.ceiling_minor ?? Number.MAX_SAFE_INTEGER,
      });
      if (result.finalMinor === cell.amount_minor) continue;
      await tx.insert(schema.recommendations).values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        roomTypeId: cell.room_type_id,
        ratePlanId: input.ratePlanId,
        stayDate: cell.stay_date,
        currentMinor: cell.amount_minor,
        suggestedMinor: result.finalMinor,
        ruleSetVersion: ruleSet.version,
        inputs: { baseMinor, occupancyBp, today, events: dayEvents.map((e) => e.name) },
        reasons: result.reasons,
      });
      created++;
    }
    return created;
  });
}

export interface RecommendationView {
  id: string;
  roomTypeId: string;
  ratePlanId: string;
  stayDate: string;
  currentMinor: number;
  suggestedMinor: number;
  computationMode: string;
  ruleSetVersion: number;
  reasons: RuleReason[];
  status: string;
}

export async function listRecommendations(ctx: Ctx, input: { propertyId: string; status: string }): Promise<RecommendationView[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(schema.recommendations)
      .where(and(eq(schema.recommendations.propertyId, input.propertyId), sql`${schema.recommendations.status} = ${input.status}`))
      .orderBy(asc(schema.recommendations.stayDate))
      .limit(1_000);
    return rows.map((r) => ({ id: r.id, roomTypeId: r.roomTypeId, ratePlanId: r.ratePlanId, stayDate: r.stayDate, currentMinor: r.currentMinor, suggestedMinor: r.suggestedMinor, computationMode: r.computationMode, ruleSetVersion: r.ruleSetVersion, reasons: r.reasons as RuleReason[], status: r.status }));
  });
}

/** A price that moved since the recommendation was made is skipped, never overwritten. */
export async function approveRecommendations(ctx: Ctx, input: { propertyId: string; ids: string[]; idempotencyKey: string }): Promise<{ applied: number; skipped: number }> {
  if (!input.ids.length) throw invalid('nothing_selected', 'Select at least one recommendation');
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'pricing.recommendations.approve', input.idempotencyKey, { ids: [...input.ids].sort() }, async () => {
      const recs = await tx.select().from(schema.recommendations).where(and(inArray(schema.recommendations.id, input.ids), eq(schema.recommendations.propertyId, input.propertyId)));
      const pending = recs.filter((r) => r.status === 'pending');
      if (!pending.length) throw conflict('nothing_pending', 'These recommendations were already decided');
      let applied = 0;
      let skipped = 0;
      for (const rec of pending) {
        const updated = await tx
          .update(schema.rateDays)
          .set({ amountMinor: rec.suggestedMinor, version: sql`${schema.rateDays.version} + 1`, updatedAt: ctx.clock.now() })
          .where(and(eq(schema.rateDays.propertyId, rec.propertyId), eq(schema.rateDays.roomTypeId, rec.roomTypeId), eq(schema.rateDays.ratePlanId, rec.ratePlanId), eq(schema.rateDays.stayDate, rec.stayDate), eq(schema.rateDays.amountMinor, rec.currentMinor), eq(schema.rateDays.locked, false)))
          .returning({ id: schema.rateDays.id });
        if (updated.length) applied++;
        else skipped++;
        await tx.update(schema.recommendations).set({ status: updated.length ? 'approved' : 'superseded', decidedBy: ctx.actor }).where(eq(schema.recommendations.id, rec.id));
      }
      const dates = pending.map((r) => r.stayDate).sort();
      if (applied) await emit(tx, ctx, { propertyId: input.propertyId, type: 'pricing.batch.committed', aggregateId: pending[0]?.id as string, payload: { from: dates[0], to: dates.at(-1), cells: applied, source: 'recommendations' } });
      await audit(tx, ctx, { propertyId: input.propertyId, action: 'pricing.recommendations.approve', entityType: 'recommendation', entityId: pending[0]?.id as string, summary: { applied, skipped, mode: 'rules' } });
      return { applied, skipped };
    }),
  );
}
