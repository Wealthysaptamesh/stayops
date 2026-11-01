'use client';

import type { HousekeepingStatus } from '@stayops/domain';
import type { PropertyCatalog, TaskView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellOff, CheckCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { CONDITION_LABEL, CONDITION_TONE, dateTime, TASK_LABEL } from '@/lib/format';
import { useSession } from '@/lib/session';

const NEXT: Partial<Record<HousekeepingStatus, { status: HousekeepingStatus; label: string }>> = {
  dirty: { status: 'cleaning', label: 'Start cleaning' },
  assigned: { status: 'cleaning', label: 'Start cleaning' },
  cleaning: { status: 'clean', label: 'Mark clean' },
  clean: { status: 'inspected', label: 'Inspected, ready' },
};

const COLUMNS: HousekeepingStatus[] = ['dirty', 'assigned', 'cleaning', 'clean'];

function TaskCard({ task, onAssign, onError }: { task: TaskView; onAssign: () => void; onError: (m: string) => void }) {
  const { base, can, property } = useSession();
  const client = useQueryClient();
  const next = NEXT[task.status];
  const canAdvance = next && can('housekeeping.transition') && (next.status !== 'inspected' || can('housekeeping.inspect'));
  const advance = useMutation({
    mutationFn: () => api(`${base}/tasks/${task.id}/transition`, { body: { expectedVersion: task.version, status: next?.status } }),
    onSuccess: () => client.invalidateQueries(),
    onError: (e) => onError(errorMessage(e)),
  });
  return (
    <li className="rounded-[var(--radius-control)] border border-line bg-surface p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="tabular text-sm font-semibold">Room {task.roomNumber}</p>
          <p className="text-xs text-muted"><span className="capitalize">{task.kind}</span>{task.notes ? ` · ${task.notes}` : ''}</p>
        </div>
        {task.priority === 'urgent' && <Badge tone="danger">Urgent</Badge>}
      </div>
      {task.assigneeLabel && (
        <p className="mt-2 text-xs text-muted">
          {task.assigneeLabel}
          {task.acknowledgedAt ? (
            <span className="ml-1 inline-flex items-center gap-1 font-medium text-success"><CheckCheck aria-hidden className="size-3" />Accepted</span>
          ) : task.status === 'assigned' ? (
            <span className="ml-1 inline-flex items-center gap-1 font-medium text-warning"><BellOff aria-hidden className="size-3" />{task.notificationStatus === 'sent' ? 'Sent, not accepted' : 'Not sent yet'}</span>
          ) : null}
        </p>
      )}
      {task.escalatedAt && <p className="mt-1 flex items-center gap-1 text-xs font-medium text-danger"><AlertTriangle aria-hidden className="size-3" />Escalated {dateTime(task.escalatedAt, property.timezone)}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {can('housekeeping.assign') && ['dirty', 'assigned'].includes(task.status) && <Button size="sm" onClick={onAssign}>{task.assigneeLabel ? 'Reassign' : 'Assign'}</Button>}
        {canAdvance && next && <Button size="sm" variant="primary" loading={advance.isPending} onClick={() => advance.mutate()}>{next.label}</Button>}
      </div>
    </li>
  );
}

export default function OperationsPage() {
  const { base, propertyId, can } = useSession();
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [assigning, setAssigning] = useState<TaskView | null>(null);
  const [requesting, setRequesting] = useState(false);
  const router = useRouter();
  const hasRooms = can('housekeeping.read');
  const tasks = useQuery({ queryKey: ['tasks', propertyId], queryFn: () => api<TaskView[]>(`${base}/tasks`), refetchInterval: 5_000, enabled: hasRooms });
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });

  // An accountant reaches this section for stock and purchases, and has no cleaning board to land on.
  useEffect(() => {
    if (!hasRooms) router.replace(can('stock.read') ? '/operations/stock' : '/operations/staff');
  }, [hasRooms, can, router]);
  if (!hasRooms) return null;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader title="Housekeeping" description="Rooms and cleaning." action={can('housekeeping.request') ? <Button variant="primary" onClick={() => setRequesting(true)}>Create task</Button> : undefined} />
      {error && <Notice tone="error" action={<Button size="sm" variant="ghost" onClick={() => setError(null)}>Dismiss</Button>}>{error}</Notice>}

      <Card>
        <CardHeader title="Housekeeping" description="Who is cleaning what, and whether they have accepted it." />
        {tasks.isPending && <Loading rows={4} />}
        {tasks.isError && <ErrorState message={errorMessage(tasks.error)} onRetry={() => tasks.refetch()} />}
        {tasks.data && tasks.data.length === 0 && <EmptyState title="No open cleaning tasks">Checkouts create tasks here automatically.</EmptyState>}
        {tasks.data && tasks.data.length > 0 && (
          <div className="grid gap-3 p-3 md:grid-cols-2 xl:grid-cols-4">
            {COLUMNS.map((status) => {
              const items = tasks.data.filter((t) => t.status === status);
              return (
                <section key={status} aria-label={TASK_LABEL[status]} className={clsx('rounded-[var(--radius-control)] bg-canvas p-2', items.length === 0 && 'hidden md:block')}>
                  <h3 className="flex items-center justify-between px-1 pb-2 text-xs font-semibold text-muted">
                    {TASK_LABEL[status]}
                    <span className="tabular">{items.length}</span>
                  </h3>
                  <ul className="flex flex-col gap-2">
                    {items.map((t) => <TaskCard key={t.id} task={t} onAssign={() => setAssigning(t)} onError={setError} />)}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </Card>

      <Card>
        <CardHeader title="All rooms" description="Cleanliness is separate from whether a room can be sold on a future date." />
        {catalog.isPending && <Loading rows={3} />}
        {catalog.data && (
          <ul className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-4 lg:grid-cols-6">
            {catalog.data.rooms.map((room) => (
              <li key={room.id} className="flex flex-col gap-1 rounded-[var(--radius-control)] border border-line p-2.5">
                <span className="tabular text-sm font-semibold">{room.number}</span>
                <Badge tone={CONDITION_TONE[room.condition as keyof typeof CONDITION_TONE] ?? 'neutral'} className="self-start">{room.condition === 'clean' ? 'Inspect' : room.condition === 'cleaning' ? 'Cleaning' : CONDITION_LABEL[room.condition]}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {assigning && <AssignDrawer task={assigning} staff={catalog.data?.staff ?? []} onClose={() => setAssigning(null)} onDone={() => { void client.invalidateQueries(); setAssigning(null); }} />}
      {requesting && <RequestDrawer rooms={catalog.data?.rooms ?? []} onClose={() => setRequesting(false)} onDone={() => { void client.invalidateQueries(); setRequesting(false); }} />}
    </div>
  );
}

function AssignDrawer({ task, staff, onClose, onDone }: { task: TaskView; staff: PropertyCatalog['staff']; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const housekeepers = staff.filter((s) => ['housekeeper', 'staff', 'manager'].includes(s.role));
  const [membership, setMembership] = useState(housekeepers[0]?.membershipId ?? '');
  const mutation = useMutation({
    mutationFn: () => api(`${base}/tasks/${task.id}/assign`, { body: { expectedVersion: task.version, assigneeMembershipId: membership || null, assigneeLabel: housekeepers.find((s) => s.membershipId === membership)?.displayName ?? 'Staff' } }),
    onSuccess: onDone,
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Assign room ${task.roomNumber}`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!membership} onClick={() => mutation.mutate()}>Assign</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Assign to" hint="They get an in-app message. If they do not accept in time, the manager is told.">
          {(p) => <Select {...p} value={membership} onChange={(e) => setMembership(e.target.value)}>{housekeepers.map((s) => <option key={s.membershipId} value={s.membershipId}>{s.displayName}</option>)}</Select>}
        </Field>
      </div>
    </Drawer>
  );
}

function RequestDrawer({ rooms, onClose, onDone }: { rooms: PropertyCatalog['rooms']; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [roomId, setRoomId] = useState(rooms[0]?.id ?? '');
  const [kind, setKind] = useState<'request' | 'stayover'>('request');
  const [notes, setNotes] = useState('');
  const [urgent, setUrgent] = useState(false);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/tasks`, { body: { roomId, kind, notes: notes || undefined, priority: urgent ? 'urgent' : 'normal' } }),
    onSuccess: onDone,
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Create housekeeping task" width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!roomId} onClick={() => mutation.mutate()}>Create task</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Room">{(p) => <Select {...p} value={roomId} onChange={(e) => setRoomId(e.target.value)}>{rooms.map((r) => <option key={r.id} value={r.id}>Room {r.number}</option>)}</Select>}</Field>
        <Field label="Type">{(p) => <Select {...p} value={kind} onChange={(e) => setKind(e.target.value as 'request' | 'stayover')}><option value="request">Reception request</option><option value="stayover">Stayover service</option></Select>}</Field>
        <Field label="Notes">{(p) => <Input {...p} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> Urgent</label>
      </div>
    </Drawer>
  );
}
