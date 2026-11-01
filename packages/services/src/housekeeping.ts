import { schema, withTenant, type Tx } from '@stayops/db';
import { canTransitionHousekeeping, conditionForTaskStatus, type HousekeepingStatus, type RoomCondition } from '@stayops/domain';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { conflict, forbidden, invalid, notFound } from './errors';
import { audit, emit, rowsOf } from './support';

export interface TaskView {
  id: string;
  propertyId: string;
  roomId: string;
  roomNumber: string;
  kind: string;
  status: HousekeepingStatus;
  priority: string;
  roomCondition: RoomCondition;
  assigneeMembershipId: string | null;
  assigneeLabel: string | null;
  notes: string;
  acknowledgedAt: Date | null;
  escalatedAt: Date | null;
  assignedAt: Date | null;
  version: number;
  createdAt: Date;
  notificationStatus: string | null;
}

export async function setRoomCondition(tx: Tx, ctx: Ctx, roomId: string, condition: RoomCondition, taskId?: string): Promise<void> {
  const [room] = await tx.select({ condition: schema.rooms.condition, propertyId: schema.rooms.propertyId }).from(schema.rooms).where(eq(schema.rooms.id, roomId)).for('update');
  if (!room) throw notFound('Room');
  if (room.condition === condition) return;
  await tx.update(schema.rooms).set({ condition, version: sql`${schema.rooms.version} + 1` }).where(eq(schema.rooms.id, roomId));
  await tx.insert(schema.roomConditionEvents).values({ tenantId: ctx.tenantId, propertyId: room.propertyId, roomId, fromCondition: room.condition, toCondition: condition, taskId, actor: ctx.actor, at: ctx.clock.now() });
}

/** One checkout creates at most one turnaround task per room, even if the event is replayed. */
export async function ensureTurnaroundTask(tx: Tx, ctx: Ctx, input: { propertyId: string; roomId: string; sourceKey: string; priority?: 'normal' | 'urgent' }): Promise<string | null> {
  const [row] = await tx
    .insert(schema.housekeepingTasks)
    .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, roomId: input.roomId, kind: 'turnaround', sourceKey: input.sourceKey, priority: input.priority ?? 'normal' })
    .onConflictDoNothing()
    .returning({ id: schema.housekeepingTasks.id });
  if (row) await emit(tx, ctx, { propertyId: input.propertyId, type: 'housekeeping.task.changed', aggregateId: row.id, payload: { status: 'dirty' } });
  return row?.id ?? null;
}

async function viewTx(tx: Tx, ctx: Ctx, where: ReturnType<typeof sql>): Promise<TaskView[]> {
  const rows = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
      SELECT t.id, t.property_id, t.room_id, r.number AS room_number, t.kind, t.status, t.priority, r.condition AS room_condition,
             t.assignee_membership_id, t.assignee_label, t.notes, t.acknowledged_at, t.escalated_at, t.assigned_at, t.version, t.created_at,
             (SELECT n.status FROM notifications n WHERE n.tenant_id = t.tenant_id AND n.task_id = t.id ORDER BY n.created_at DESC LIMIT 1) AS notification_status
      FROM housekeeping_tasks t JOIN rooms r ON r.tenant_id = t.tenant_id AND r.id = t.room_id
      WHERE t.tenant_id = ${ctx.tenantId}::uuid AND ${where}
      ORDER BY CASE t.priority WHEN 'urgent' THEN 0 ELSE 1 END, t.created_at`),
  );
  const date = (v: unknown) => (v ? new Date(v as string) : null);
  return rows.map((r) => ({
    id: r.id as string,
    propertyId: r.property_id as string,
    roomId: r.room_id as string,
    roomNumber: r.room_number as string,
    kind: r.kind as string,
    status: r.status as HousekeepingStatus,
    priority: r.priority as string,
    roomCondition: r.room_condition as RoomCondition,
    assigneeMembershipId: (r.assignee_membership_id as string) ?? null,
    assigneeLabel: (r.assignee_label as string) ?? null,
    notes: r.notes as string,
    acknowledgedAt: date(r.acknowledged_at),
    escalatedAt: date(r.escalated_at),
    assignedAt: date(r.assigned_at),
    version: r.version as number,
    createdAt: new Date(r.created_at as string),
    notificationStatus: (r.notification_status as string) ?? null,
  }));
}

export async function listTasks(ctx: Ctx, input: { propertyId: string; includeDone?: boolean; assigneeMembershipId?: string }): Promise<TaskView[]> {
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    viewTx(
      tx,
      ctx,
      sql`t.property_id = ${input.propertyId}::uuid
        ${input.includeDone ? sql`` : sql`AND t.status <> 'inspected'`}
        ${input.assigneeMembershipId ? sql`AND t.assignee_membership_id = ${input.assigneeMembershipId}::uuid` : sql``}`,
    ),
  );
}

async function taskTx(tx: Tx, ctx: Ctx, id: string): Promise<TaskView> {
  const [view] = await viewTx(tx, ctx, sql`t.id = ${id}::uuid`);
  if (!view) throw notFound('Task');
  return view;
}

async function lockTask(tx: Tx, id: string, expectedVersion?: number) {
  const [task] = await tx.select().from(schema.housekeepingTasks).where(eq(schema.housekeepingTasks.id, id)).for('update');
  if (!task) throw notFound('Task');
  if (expectedVersion !== undefined && task.version !== expectedVersion) throw conflict('version_conflict', 'This task was updated by someone else. Reload to see the latest.');
  return task;
}

export async function createTask(ctx: Ctx, input: { propertyId: string; roomId: string; kind: 'stayover' | 'request'; notes?: string; priority?: 'normal' | 'urgent' }): Promise<TaskView> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx
      .insert(schema.housekeepingTasks)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, roomId: input.roomId, kind: input.kind, notes: input.notes ?? '', priority: input.priority ?? 'normal' })
      .returning({ id: schema.housekeepingTasks.id });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'task.create', entityType: 'housekeeping_task', entityId: row?.id as string, summary: { kind: input.kind } });
    return taskTx(tx, ctx, row?.id as string);
  });
}

/** Assignment queues a notification. A failed delivery never loses the task. */
export async function assignTask(ctx: Ctx, input: { taskId: string; expectedVersion: number; assigneeMembershipId: string | null; assigneeLabel: string }): Promise<TaskView> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const task = await lockTask(tx, input.taskId, input.expectedVersion);
    if (!canTransitionHousekeeping(task.status, 'assigned')) throw invalid('invalid_transition', `A ${task.status} task cannot be assigned`);
    if (input.assigneeMembershipId) {
      const [grant] = await tx.select({ id: schema.propertyGrants.id }).from(schema.propertyGrants).where(and(eq(schema.propertyGrants.propertyId, task.propertyId), eq(schema.propertyGrants.membershipId, input.assigneeMembershipId)));
      if (!grant) throw notFound('Staff member');
    }
    await tx
      .update(schema.housekeepingTasks)
      .set({ status: 'assigned', assigneeMembershipId: input.assigneeMembershipId, assigneeLabel: input.assigneeLabel, assignedAt: ctx.clock.now(), acknowledgedAt: null, version: sql`${schema.housekeepingTasks.version} + 1` })
      .where(eq(schema.housekeepingTasks.id, task.id));
    const [room] = await tx.select({ number: schema.rooms.number }).from(schema.rooms).where(eq(schema.rooms.id, task.roomId));
    await tx.insert(schema.notifications).values({
      tenantId: ctx.tenantId,
      propertyId: task.propertyId,
      kind: 'task.assigned',
      taskId: task.id,
      recipientMembershipId: input.assigneeMembershipId,
      channel: 'in_app',
      title: `Clean room ${room?.number}`,
      body: `Assigned to ${input.assigneeLabel}`,
    });
    await emit(tx, ctx, { propertyId: task.propertyId, type: 'housekeeping.task.changed', aggregateId: task.id, aggregateVersion: task.version + 1, payload: { status: 'assigned' } });
    await audit(tx, ctx, { propertyId: task.propertyId, action: 'task.assign', entityType: 'housekeeping_task', entityId: task.id, summary: { assignee: input.assigneeLabel } });
    return taskTx(tx, ctx, task.id);
  });
}

/** "Sent" is a delivery fact. This is the separate fact that a person accepted the work. */
export async function acknowledgeTask(ctx: Ctx, input: { taskId: string }): Promise<TaskView> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const task = await lockTask(tx, input.taskId);
    if (!task.acknowledgedAt) {
      await tx.update(schema.housekeepingTasks).set({ acknowledgedAt: ctx.clock.now(), version: sql`${schema.housekeepingTasks.version} + 1` }).where(eq(schema.housekeepingTasks.id, task.id));
      await audit(tx, ctx, { propertyId: task.propertyId, action: 'task.acknowledge', entityType: 'housekeeping_task', entityId: task.id });
    }
    return taskTx(tx, ctx, task.id);
  });
}

export async function transitionTask(ctx: Ctx, input: { taskId: string; expectedVersion: number; status: HousekeepingStatus; canInspect: boolean }): Promise<TaskView> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const task = await lockTask(tx, input.taskId, input.expectedVersion);
    if (!canTransitionHousekeeping(task.status, input.status)) throw invalid('invalid_transition', `A ${task.status} task cannot move to ${input.status}`);
    if (input.status === 'inspected' && !input.canInspect) throw forbidden('Only a supervisor or manager can mark a room inspected');
    const [property] = await tx.select({ requiresInspection: schema.properties.requiresInspection }).from(schema.properties).where(eq(schema.properties.id, task.propertyId));
    const done = input.status === 'inspected' || (input.status === 'clean' && !property?.requiresInspection);
    await tx
      .update(schema.housekeepingTasks)
      .set({ status: input.status, completedAt: done ? ctx.clock.now() : null, acknowledgedAt: task.acknowledgedAt ?? (input.status === 'cleaning' ? ctx.clock.now() : null), version: sql`${schema.housekeepingTasks.version} + 1` })
      .where(eq(schema.housekeepingTasks.id, task.id));
    await setRoomCondition(tx, ctx, task.roomId, conditionForTaskStatus(input.status, property?.requiresInspection ?? true), task.id);
    await emit(tx, ctx, { propertyId: task.propertyId, type: 'housekeeping.task.changed', aggregateId: task.id, aggregateVersion: task.version + 1, payload: { status: input.status } });
    await audit(tx, ctx, { propertyId: task.propertyId, action: 'task.transition', entityType: 'housekeeping_task', entityId: task.id, summary: { from: task.status, to: input.status } });
    return taskTx(tx, ctx, task.id);
  });
}

export async function markRoomCondition(ctx: Ctx, input: { roomId: string; condition: RoomCondition }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await setRoomCondition(tx, ctx, input.roomId, input.condition);
    const [room] = await tx.select({ propertyId: schema.rooms.propertyId }).from(schema.rooms).where(eq(schema.rooms.id, input.roomId));
    await audit(tx, ctx, { propertyId: room?.propertyId, action: 'room.condition', entityType: 'room', entityId: input.roomId, summary: { condition: input.condition } });
  });
}

/** Tasks assigned without acknowledgment past the configured interval escalate to the manager once. */
export async function escalateUnacknowledged(ctx: Ctx, propertyId: string): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, propertyId));
    if (!property) return 0;
    const cutoff = new Date(ctx.clock.now().getTime() - property.taskAckEscalationMinutes * 60_000);
    const stale = rowsOf<{ id: string; room_number: string; assignee_label: string | null }>(
      await tx.execute(sql`
        SELECT t.id, r.number AS room_number, t.assignee_label FROM housekeeping_tasks t
        JOIN rooms r ON r.tenant_id = t.tenant_id AND r.id = t.room_id
        WHERE t.tenant_id = ${ctx.tenantId}::uuid AND t.property_id = ${propertyId}::uuid AND t.status = 'assigned'
          AND t.acknowledged_at IS NULL AND t.escalated_at IS NULL AND t.assigned_at <= ${cutoff}
        FOR UPDATE OF t`),
    );
    for (const task of stale) {
      await tx.update(schema.housekeepingTasks).set({ escalatedAt: ctx.clock.now() }).where(eq(schema.housekeepingTasks.id, task.id));
      await tx.insert(schema.notifications).values({
        tenantId: ctx.tenantId,
        propertyId,
        kind: 'task.escalated',
        taskId: task.id,
        recipientRole: 'manager',
        channel: 'in_app',
        title: `Room ${task.room_number} has not been accepted`,
        body: `Assigned to ${task.assignee_label ?? 'staff'} more than ${property.taskAckEscalationMinutes} minutes ago`,
      });
    }
    return stale.length;
  });
}

export async function openTaskRoomIds(tx: Tx, ctx: Ctx, propertyId: string): Promise<string[]> {
  const rows = await tx
    .select({ roomId: schema.housekeepingTasks.roomId })
    .from(schema.housekeepingTasks)
    .where(and(eq(schema.housekeepingTasks.tenantId, ctx.tenantId), eq(schema.housekeepingTasks.propertyId, propertyId), ne(schema.housekeepingTasks.status, 'inspected')))
    .orderBy(asc(schema.housekeepingTasks.createdAt));
  return rows.map((r) => r.roomId);
}

export async function roomsOf(tx: Tx, ids: readonly string[]) {
  if (!ids.length) return [];
  return tx.select().from(schema.rooms).where(inArray(schema.rooms.id, [...ids]));
}
