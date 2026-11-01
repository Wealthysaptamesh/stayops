import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, instantInZone, localDateInZone } from '@stayops/domain';
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { conflict, DomainError, invalid, notFound } from './errors';
import { audit, rowsOf } from './support';

const DUPLICATE_WINDOW_MS = 60_000;
const LATE_GRACE_MS = 5 * 60_000;
/** A clock-in up to this long before a shift counts toward that shift. */
const EARLY_MATCH_MS = 4 * 3_600_000;
const STALE_OPEN_MS = 20 * 3_600_000;

async function assertGrant(tx: Tx, ctx: Ctx, propertyId: string, membershipId: string): Promise<void> {
  const [row] = await tx
    .select({ id: schema.propertyGrants.id })
    .from(schema.propertyGrants)
    .where(and(eq(schema.propertyGrants.tenantId, ctx.tenantId), eq(schema.propertyGrants.propertyId, propertyId), eq(schema.propertyGrants.membershipId, membershipId)));
  if (!row) throw notFound('Staff member');
}

export async function scheduleShift(ctx: Ctx, input: { propertyId: string; membershipId: string; startDate: string; startTime: string; endTime: string }): Promise<{ id: string; startsAt: Date; endsAt: Date }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await assertGrant(tx, ctx, input.propertyId, input.membershipId);
    const [property] = await tx.select({ timezone: schema.properties.timezone }).from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) throw notFound('Property');
    const startsAt = instantInZone(input.startDate, input.startTime, property.timezone);
    // An end time at or before the start means the shift finishes the next morning.
    const endDate = input.endTime <= input.startTime ? addDays(input.startDate, 1) : input.startDate;
    const endsAt = instantInZone(endDate, input.endTime, property.timezone);
    const [row] = await tx
      .insert(schema.staffShifts)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, membershipId: input.membershipId, startDate: input.startDate, startsAt, endsAt, createdBy: ctx.actor })
      .returning({ id: schema.staffShifts.id });
    return { id: row?.id as string, startsAt, endsAt };
  });
}

export interface PunchResult {
  id: string;
  at: Date;
  duplicate: boolean;
}

/** Records what happened, as it happened. Raw punches are never edited; a double tap is treated as one. */
export async function recordPunch(ctx: Ctx, input: { propertyId: string; membershipId: string; action: 'in' | 'out'; source: 'self' | 'kiosk' }): Promise<PunchResult> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await assertGrant(tx, ctx, input.propertyId, input.membershipId);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`punch:${input.membershipId}`}))`);
    const now = ctx.clock.now();
    const [latest] = await tx
      .select()
      .from(schema.attendancePunches)
      .where(and(eq(schema.attendancePunches.propertyId, input.propertyId), eq(schema.attendancePunches.membershipId, input.membershipId)))
      .orderBy(sql`${schema.attendancePunches.at} DESC`)
      .limit(1);
    if (latest && latest.action === input.action && now.getTime() - latest.at.getTime() < DUPLICATE_WINDOW_MS) {
      return { id: latest.id, at: latest.at, duplicate: true };
    }
    const [row] = await tx
      .insert(schema.attendancePunches)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, membershipId: input.membershipId, action: input.action, at: now, source: input.source, recordedBy: ctx.actor })
      .returning({ id: schema.attendancePunches.id });
    return { id: row?.id as string, at: now, duplicate: false };
  });
}

/** Raw punches for one person. A clock-in left open this long is a missed clock-out, never a shift still running. */
export async function myAttendance(ctx: Ctx, input: { propertyId: string; membershipId: string }) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const punches = await tx
      .select({ id: schema.attendancePunches.id, action: schema.attendancePunches.action, at: schema.attendancePunches.at })
      .from(schema.attendancePunches)
      .where(and(eq(schema.attendancePunches.propertyId, input.propertyId), eq(schema.attendancePunches.membershipId, input.membershipId)))
      .orderBy(sql`${schema.attendancePunches.at} DESC`)
      .limit(10);
    const latest = punches[0];
    const open = latest?.action === 'in';
    const stale = open && ctx.clock.now().getTime() - latest.at.getTime() > STALE_OPEN_MS;
    return { clockedIn: open && !stale, since: open && !stale ? latest.at : null, missedClockOut: stale ? latest.at : null, punches };
  });
}

export async function requestCorrection(ctx: Ctx, input: { propertyId: string; membershipId: string; punchId?: string; action: 'in' | 'out'; correctedAt: Date; reason: string }): Promise<{ id: string }> {
  if (!input.reason.trim()) throw invalid('reason_required', 'A reason is required');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await assertGrant(tx, ctx, input.propertyId, input.membershipId);
    if (input.punchId) {
      const [punch] = await tx.select({ id: schema.attendancePunches.id }).from(schema.attendancePunches).where(and(eq(schema.attendancePunches.id, input.punchId), eq(schema.attendancePunches.membershipId, input.membershipId)));
      if (!punch) throw notFound('Punch');
    }
    const [row] = await tx
      .insert(schema.attendanceCorrections)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, membershipId: input.membershipId, punchId: input.punchId, action: input.action, correctedAt: input.correctedAt, reason: input.reason, requestedBy: ctx.actor })
      .returning({ id: schema.attendanceCorrections.id });
    return { id: row?.id as string };
  });
}

export async function decideCorrection(ctx: Ctx, input: { correctionId: string; approve: boolean; note?: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.select().from(schema.attendanceCorrections).where(eq(schema.attendanceCorrections.id, input.correctionId)).for('update');
    if (!row) throw notFound('Correction');
    if (row.status !== 'pending') throw conflict('invalid_state', 'This correction has already been decided');
    // A manager may enter a correction for someone else and approve it, but nobody decides their own hours.
    const [subject] = await tx.select({ userId: schema.memberships.userId }).from(schema.memberships).where(eq(schema.memberships.id, row.membershipId));
    if (subject && ctx.actor === `user:${subject.userId}`) throw new DomainError('cannot_decide_own_correction', 'Someone else must approve a correction to your own attendance', 403);
    await tx
      .update(schema.attendanceCorrections)
      .set({ status: input.approve ? 'approved' : 'rejected', decidedBy: ctx.actor, decidedAt: ctx.clock.now(), decisionNote: input.note })
      .where(eq(schema.attendanceCorrections.id, row.id));
    await audit(tx, ctx, { propertyId: row.propertyId, action: input.approve ? 'attendance.correction_approve' : 'attendance.correction_reject', entityType: 'attendance_correction', entityId: row.id, reason: input.note ?? row.reason });
  });
}

export interface AttendanceRow {
  membershipId: string;
  staffName: string;
  workDate: string;
  shiftId: string | null;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  firstIn: Date | null;
  lastOut: Date | null;
  /** Null when hours cannot be known. A missing punch is never guessed. */
  workedMinutes: number | null;
  flags: string[];
  corrected: boolean;
  pendingCorrections: number;
}

/** Hours come from raw punches with approved corrections overlaid. This is a record, not a payroll calculation. */
export async function attendanceSheet(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<AttendanceRow[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select({ timezone: schema.properties.timezone }).from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) return [];
    const windowStart = instantInZone(addDays(input.from, -1), '00:00', property.timezone);
    const windowEnd = instantInZone(addDays(input.to, 2), '00:00', property.timezone);
    const now = ctx.clock.now();

    const shifts = await tx
      .select()
      .from(schema.staffShifts)
      .where(and(eq(schema.staffShifts.propertyId, input.propertyId), gte(schema.staffShifts.startDate, addDays(input.from, -1)), lt(schema.staffShifts.startDate, addDays(input.to, 1))))
      .orderBy(asc(schema.staffShifts.startsAt));
    const punches = await tx
      .select()
      .from(schema.attendancePunches)
      .where(and(eq(schema.attendancePunches.propertyId, input.propertyId), gte(schema.attendancePunches.at, windowStart), lt(schema.attendancePunches.at, windowEnd)))
      .orderBy(asc(schema.attendancePunches.at));
    const corrections = await tx.select().from(schema.attendanceCorrections).where(and(eq(schema.attendanceCorrections.propertyId, input.propertyId), gte(schema.attendanceCorrections.correctedAt, windowStart), lt(schema.attendanceCorrections.correctedAt, windowEnd)));
    const names = new Map(
      rowsOf<{ membership_id: string; display_name: string }>(
        await tx.execute(sql`SELECT m.id AS membership_id, u.display_name FROM memberships m JOIN user_identities u ON u.id = m.user_id WHERE m.tenant_id = ${ctx.tenantId}::uuid`),
      ).map((r) => [r.membership_id, r.display_name]),
    );

    const members = new Set<string>([...shifts.map((s) => s.membershipId), ...punches.map((p) => p.membershipId), ...corrections.map((c) => c.membershipId)]);
    const rows = new Map<string, AttendanceRow>();
    const rowFor = (membershipId: string, workDate: string, shiftId: string | null) => {
      const key = `${membershipId}:${workDate}:${shiftId ?? ''}`;
      let row = rows.get(key);
      if (!row) {
        const shift = shifts.find((s) => s.id === shiftId);
        row = { membershipId, staffName: names.get(membershipId) ?? 'Staff', workDate, shiftId, scheduledStart: shift?.startsAt ?? null, scheduledEnd: shift?.endsAt ?? null, firstIn: null, lastOut: null, workedMinutes: null, flags: [], corrected: false, pendingCorrections: 0 };
        rows.set(key, row);
      }
      return row;
    };

    for (const membershipId of members) {
      const approved = corrections.filter((c) => c.membershipId === membershipId && c.status === 'approved');
      // Approved corrections overlay the raw record: a replacement moves a punch's time, anything else adds a punch.
      const effective: Array<{ action: 'in' | 'out'; at: Date; corrected: boolean }> = punches
        .filter((p) => p.membershipId === membershipId)
        .map((p) => {
          // Several corrections to one punch: the last one approved is the decision that stands.
          const replacement = approved.filter((c) => c.punchId === p.id).sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0))[0];
          return { action: replacement?.action ?? p.action, at: replacement?.correctedAt ?? p.at, corrected: Boolean(replacement) };
        });
      for (const c of approved) if (!c.punchId) effective.push({ action: c.action, at: c.correctedAt, corrected: true });
      effective.sort((a, b) => a.at.getTime() - b.at.getTime());

      const myShifts = shifts.filter((s) => s.membershipId === membershipId);
      const place = (at: Date) => {
        const shift = myShifts.find((s) => at.getTime() >= s.startsAt.getTime() - EARLY_MATCH_MS && at.getTime() <= s.endsAt.getTime());
        return { shiftId: shift?.id ?? null, workDate: shift?.startDate ?? localDateInZone(at, property.timezone) };
      };

      let open: { at: Date; corrected: boolean } | null = null;
      const addMinutes = (row: AttendanceRow, minutes: number) => {
        row.workedMinutes = (row.workedMinutes ?? 0) + minutes;
      };
      for (const punch of effective) {
        if (punch.action === 'in') {
          if (open) {
            const { shiftId, workDate } = place(open.at);
            rowFor(membershipId, workDate, shiftId).flags.push('missing_clock_out');
          }
          open = { at: punch.at, corrected: punch.corrected };
          const { shiftId, workDate } = place(punch.at);
          const row = rowFor(membershipId, workDate, shiftId);
          row.firstIn ??= punch.at;
          row.corrected ||= punch.corrected;
        } else if (open) {
          const { shiftId, workDate } = place(open.at);
          const row = rowFor(membershipId, workDate, shiftId);
          addMinutes(row, Math.round((punch.at.getTime() - open.at.getTime()) / 60_000));
          row.lastOut = punch.at;
          row.corrected ||= punch.corrected;
          open = null;
        } else {
          const { shiftId, workDate } = place(punch.at);
          const row = rowFor(membershipId, workDate, shiftId);
          row.lastOut = punch.at;
          row.flags.push('missing_clock_in');
          row.corrected ||= punch.corrected;
        }
      }
      if (open) {
        const { shiftId, workDate } = place(open.at);
        const row = rowFor(membershipId, workDate, shiftId);
        row.workedMinutes = null;
        row.flags.push('missing_clock_out');
      }

      for (const shift of myShifts) {
        const row = rowFor(membershipId, shift.startDate, shift.id);
        if (!row.firstIn && !row.lastOut && shift.endsAt <= now) row.flags.push('no_punches');
        if (row.firstIn && row.firstIn.getTime() > shift.startsAt.getTime() + LATE_GRACE_MS) row.flags.push('late');
      }

      for (const c of corrections.filter((x) => x.membershipId === membershipId && x.status === 'pending')) {
        const { shiftId, workDate } = place(c.correctedAt);
        rowFor(membershipId, workDate, shiftId).pendingCorrections++;
      }
    }

    // Hours for part of a day would read as the whole of it, so a day with a missing punch reports none.
    for (const row of rows.values()) {
      if (row.flags.includes('missing_clock_in') || row.flags.includes('missing_clock_out')) row.workedMinutes = null;
    }
    return [...rows.values()]
      .filter((r) => r.workDate >= input.from && r.workDate < input.to)
      .sort((a, b) => a.workDate.localeCompare(b.workDate) || a.staffName.localeCompare(b.staffName));
  });
}

export async function listPendingCorrections(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ id: string; membership_id: string; display_name: string; action: string; corrected_at: string; reason: string }>(
      await tx.execute(sql`SELECT c.id, c.membership_id, u.display_name, c.action, c.corrected_at, c.reason FROM attendance_corrections c
        JOIN memberships m ON m.tenant_id = c.tenant_id AND m.id = c.membership_id JOIN user_identities u ON u.id = m.user_id
        WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.property_id = ${propertyId}::uuid AND c.status = 'pending' ORDER BY c.created_at`),
    );
    return rows.map((r) => ({ id: r.id, membershipId: r.membership_id, staffName: r.display_name, action: r.action, correctedAt: new Date(r.corrected_at), reason: r.reason }));
  });
}

const FLAG_LABEL: Record<string, string> = { missing_clock_out: 'Missing clock-out', missing_clock_in: 'Missing clock-in', late: 'Late', no_punches: 'No punches' };

export async function exportAttendanceCsv(ctx: Ctx, input: { propertyId: string; from: string; to: string }): Promise<string> {
  const rows = await attendanceSheet(ctx, input);
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const lines = rows.map((r) => [r.staffName, r.workDate, r.scheduledStart?.toISOString() ?? '', r.firstIn?.toISOString() ?? '', r.lastOut?.toISOString() ?? '', r.workedMinutes === null ? '' : String(r.workedMinutes), r.flags.map((f) => FLAG_LABEL[f] ?? f).join('; '), r.corrected ? 'Yes' : 'No'].map(esc).join(','));
  return [`"Attendance record for ${input.from} to ${input.to} (end exclusive). This is not a payroll calculation."`, 'Staff,Work date,Scheduled start,First in,Last out,Worked minutes,Flags,Corrected', ...lines].join('\n');
}
