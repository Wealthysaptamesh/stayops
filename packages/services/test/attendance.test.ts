import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { attendanceSheet, decideCorrection, exportAttendanceCsv, myAttendance, recordPunch, requestCorrection, scheduleShift } from '../src/attendance';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

async function member(h: TestHotel, name: string): Promise<string> {
  const admin = testAdmin();
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [`test:${randomUUID()}`, 'staff@example.test', name]);
  const { rows: m } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'staff')`, [h.tenantId, m[0]!.id, h.propertyId]);
  return m[0]!.id;
}

const at = (h: TestHotel, iso: string) => h.clock.set(iso);

describe('T15 attendance', () => {
  let h: TestHotel;
  let staff: string;

  beforeAll(async () => {
    h = await makeHotel();
    staff = await member(h, 'Ramesh Kumar');
  });

  afterAll(closeTestDb);

  it('nobody can approve a correction to their own attendance', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Self Approver');
    const { rows } = await testAdmin().query<{ user_id: string }>(`SELECT user_id FROM memberships WHERE id = $1`, [m]);
    const self = { ...hotel.ctx, actor: `user:${rows[0]!.user_id}` };
    at(hotel, '2026-11-02T04:00:00Z');
    const c = await requestCorrection(self, { propertyId: hotel.propertyId, membershipId: m, action: 'in', correctedAt: new Date('2026-11-02T03:30:00Z'), reason: 'Forgot to clock in' });
    await expect(code(decideCorrection(self, { correctionId: c.id, approve: true }))).resolves.toBe('cannot_decide_own_correction');
    await decideCorrection(hotel.ctx, { correctionId: c.id, approve: true });
    const sheet = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(sheet[0]!.corrected).toBe(true);
  });

  it('shows a person whether they are clocked in, and only their own punches', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Clocked In');
    const other = await member(hotel, 'Someone Else');
    await expect(myAttendance(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m })).resolves.toMatchObject({ clockedIn: false, punches: [] });
    at(hotel, '2026-11-02T03:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: other, action: 'in', source: 'self' });
    at(hotel, '2026-11-02T04:00:00Z');
    const mine = await myAttendance(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m });
    expect(mine.clockedIn).toBe(true);
    expect(mine.punches).toHaveLength(1);
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', source: 'self' });
    await expect(myAttendance(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m })).resolves.toMatchObject({ clockedIn: false });
  });

  it('an overnight shift crosses midnight and belongs to the day it started', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Night Porter');
    const shift = await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-02', startTime: '22:00', endTime: '06:00' });
    at(hotel, '2026-11-02T16:30:00Z'); // 22:00 IST
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    at(hotel, '2026-11-03T00:30:00Z'); // 06:00 IST next day
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', source: 'self' });
    const sheet = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-04' });
    const rows = sheet.filter((r) => r.membershipId === m);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workDate: '2026-11-02', shiftId: shift.id, workedMinutes: 480, flags: [] });
  });

  it('the shift end is on the next day when it is earlier than the start', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Night Porter');
    const shift = await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-02', startTime: '22:00', endTime: '06:00' });
    expect(shift.startsAt.toISOString()).toBe('2026-11-02T16:30:00.000Z');
    expect(shift.endsAt.toISOString()).toBe('2026-11-03T00:30:00.000Z');
  });

  it('a duplicate tap within a minute is ignored, and the original stays', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Tapper');
    at(hotel, '2026-11-02T03:30:00Z');
    const first = await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    hotel.clock.advanceMinutes(0.5);
    const second = await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    expect(second).toMatchObject({ duplicate: true, id: first.id });
    const { rows } = await testAdmin().query(`SELECT id FROM attendance_punches WHERE membership_id = $1`, [m]);
    expect(rows).toHaveLength(1);
  });

  it('flags a missing clock-out rather than inventing hours', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Forgetful');
    await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-02', startTime: '09:00', endTime: '17:00' });
    at(hotel, '2026-11-02T03:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    const [row] = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(row).toMatchObject({ workedMinutes: null, flags: ['missing_clock_out'] });
  });

  it('flags a late arrival against the shift', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Late');
    await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-02', startTime: '09:00', endTime: '17:00' });
    at(hotel, '2026-11-02T04:00:00Z'); // 09:30 IST
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    at(hotel, '2026-11-02T11:30:00Z'); // 17:00 IST
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', source: 'self' });
    const [row] = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(row).toMatchObject({ workedMinutes: 450, flags: ['late'] });
  });

  it('shows a scheduled shift with no punches as missed', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Absent');
    await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-01', startTime: '09:00', endTime: '17:00' });
    const [row] = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-01', to: '2026-11-02' });
    expect(row).toMatchObject({ workedMinutes: null, flags: ['no_punches'] });
  });

  it('a correction keeps the original punch and records who approved it', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Corrected');
    await scheduleShift(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, startDate: '2026-11-02', startTime: '09:00', endTime: '17:00' });
    at(hotel, '2026-11-02T03:30:00Z');
    const original = await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    at(hotel, '2026-11-02T12:00:00Z');
    const correction = await requestCorrection(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', correctedAt: new Date('2026-11-02T11:30:00Z'), reason: 'Forgot to clock out' });

    // Pending corrections change nothing.
    expect((await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' }))[0]).toMatchObject({ workedMinutes: null, pendingCorrections: 1 });

    await decideCorrection(hotel.ctx, { correctionId: correction.id, approve: true });
    const [row] = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(row).toMatchObject({ workedMinutes: 480, pendingCorrections: 0, corrected: true });

    const { rows } = await testAdmin().query<{ at: Date }>(`SELECT at FROM attendance_punches WHERE id = $1`, [original.id]);
    expect(rows[0]!.at.toISOString()).toBe('2026-11-02T03:30:00.000Z');
    const { rows: c } = await testAdmin().query<{ decided_by: string; status: string }>(`SELECT decided_by, status FROM attendance_corrections WHERE id = $1`, [correction.id]);
    expect(c[0]).toEqual({ decided_by: hotel.ctx.actor, status: 'approved' });
  });

  it('a correction can replace the time of a raw punch without changing it', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Wrong time');
    at(hotel, '2026-11-02T03:30:00Z');
    const punch = await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    at(hotel, '2026-11-02T11:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', source: 'self' });
    const c = await requestCorrection(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, punchId: punch.id, action: 'in', correctedAt: new Date('2026-11-02T04:30:00Z'), reason: 'Tablet clock was wrong' });
    await decideCorrection(hotel.ctx, { correctionId: c.id, approve: true });
    const [row] = await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(row).toMatchObject({ workedMinutes: 420, corrected: true });
  });

  it('a rejected correction changes nothing and a decision cannot be made twice', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Rejected');
    at(hotel, '2026-11-02T03:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    const c = await requestCorrection(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', correctedAt: new Date('2026-11-02T11:30:00Z'), reason: 'x' });
    await decideCorrection(hotel.ctx, { correctionId: c.id, approve: false, note: 'No record of this' });
    expect((await attendanceSheet(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' }))[0]).toMatchObject({ workedMinutes: null });
    await expect(code(decideCorrection(hotel.ctx, { correctionId: c.id, approve: true }))).resolves.toBe('invalid_state');
  });

  it('a correction needs a reason', async () => {
    await expect(code(requestCorrection(h.ctx, { propertyId: h.propertyId, membershipId: staff, action: 'in', correctedAt: new Date(), reason: ' ' }))).resolves.toBe('reason_required');
  });

  it('raw punches cannot be edited or deleted, even by the owner role', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Immutable');
    const punch = await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    await expect(testAdmin().query(`UPDATE attendance_punches SET at = now() WHERE id = $1`, [punch.id])).rejects.toThrow(/append-only/);
    await expect(testAdmin().query(`DELETE FROM attendance_punches WHERE id = $1`, [punch.id])).rejects.toThrow(/append-only/);
  });

  it('refuses a punch for someone with no grant on the property', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const m = await member(b, 'Other hotel');
    await expect(code(recordPunch(a.ctx, { propertyId: a.propertyId, membershipId: m, action: 'in', source: 'self' }))).resolves.toBe('not_found');
  });

  it('never shows another property or tenant', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const m = await member(b, 'Other');
    await recordPunch(b.ctx, { propertyId: b.propertyId, membershipId: m, action: 'in', source: 'self' });
    expect(await attendanceSheet(a.ctx, { propertyId: a.propertyId, from: '2026-11-01', to: '2026-11-30' })).toEqual([]);
    expect(await attendanceSheet(a.ctx, { propertyId: b.propertyId, from: '2026-11-01', to: '2026-11-30' })).toEqual([]);
  });

  it('exports minutes and flags, and states that it is not a payroll calculation', async () => {
    const hotel = await makeHotel();
    const m = await member(hotel, 'Exported');
    at(hotel, '2026-11-02T03:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'in', source: 'self' });
    at(hotel, '2026-11-02T11:30:00Z');
    await recordPunch(hotel.ctx, { propertyId: hotel.propertyId, membershipId: m, action: 'out', source: 'self' });
    const csv = await exportAttendanceCsv(hotel.ctx, { propertyId: hotel.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(csv).toContain('Exported');
    expect(csv).toContain('480');
    expect(csv.toLowerCase()).toContain('not a payroll calculation');
    expect(csv).not.toMatch(/₹|wage|salary/i);
  });
});
