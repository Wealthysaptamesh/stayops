'use client';

import type { HousekeepingStatus } from '@stayops/domain';
import type { TaskView } from '@stayops/services';
import { Badge, Button, EmptyState, ErrorState, Loading, Notice } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, LogOut, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { ClockCard } from '@/components/clock-card';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';
import { SIGNED_OUT_PATH, startSigningOut } from '@/lib/sign-in-path';

const STEP: Partial<Record<HousekeepingStatus, { status: HousekeepingStatus; label: string; help: string }>> = {
  dirty: { status: 'cleaning', label: 'Start cleaning', help: 'Not started' },
  assigned: { status: 'cleaning', label: 'Start cleaning', help: 'Assigned to you' },
  cleaning: { status: 'clean', label: 'Finished cleaning', help: 'In progress' },
  clean: { status: 'inspected', label: 'Inspected, room ready', help: 'Waiting for inspection' },
};

/** The housekeeper's whole view: rooms and one big next step. No guest names, balances or revenue. */
export default function StaffTasksPage() {
  const { base, propertyId, can, property } = useSession();
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const hasRooms = can('housekeeping.read');
  const query = useQuery({ queryKey: ['tasks', propertyId], queryFn: () => api<TaskView[]>(`${base}/tasks`), refetchInterval: 5_000, enabled: hasRooms });

  const advance = useMutation({
    mutationFn: ({ task, status }: { task: TaskView; status: HousekeepingStatus }) => api(`${base}/tasks/${task.id}/transition`, { body: { expectedVersion: task.version, status } }),
    onSuccess: () => {
      setError(null);
      return client.invalidateQueries();
    },
    onError: (e) => {
      setError(e instanceof ApiError && e.code === 'version_conflict' ? 'This room was just updated by someone else. The list has refreshed.' : errorMessage(e));
      void client.invalidateQueries();
    },
  });
  const accept = useMutation({
    mutationFn: (task: TaskView) => api(`${base}/tasks/${task.id}/acknowledge`, { method: 'POST' }),
    onSuccess: () => client.invalidateQueries(),
    onError: (e) => setError(errorMessage(e)),
  });

  async function signOut() {
    startSigningOut();
    await api('/auth/sign-out', { method: 'POST' }).catch(() => undefined);
    window.location.assign(SIGNED_OUT_PATH);
  }

  const tasks = query.data ?? [];

  return (
    <div className="mx-auto flex min-h-dvh max-w-lg flex-col bg-canvas">
      <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-line bg-surface px-4 py-3">
        <div className="min-w-0">
          <h1 className="text-base font-semibold">{hasRooms ? 'My rooms' : 'My day'}</h1>
          <p className="truncate text-xs text-muted">{property.propertyName}</p>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="md" aria-label="Refresh" onClick={() => query.refetch()}>
            <RefreshCw aria-hidden className={query.isFetching ? 'size-5 animate-spin' : 'size-5'} />
          </Button>
          <Button variant="ghost" size="md" aria-label="Sign out" onClick={signOut}>
            <LogOut aria-hidden className="size-5" />
          </Button>
        </div>
      </header>
      <main className="flex flex-1 flex-col gap-3 p-4">
        <ClockCard large />
        {error && <Notice tone="error">{error}</Notice>}
        {hasRooms && query.isPending && <Loading label="Loading rooms" rows={6} />}
        {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
        {query.data && tasks.length === 0 && <EmptyState title="All rooms are done">New rooms appear here as guests check out.</EmptyState>}
        {tasks.map((task) => {
          const step = STEP[task.status];
          const allowed = step && (step.status !== 'inspected' || can('housekeeping.inspect'));
          const needsAccept = task.status === 'assigned' && !task.acknowledgedAt;
          return (
            <article key={task.id} className="rounded-[var(--radius-card)] border border-line bg-surface p-4" aria-label={`Room ${task.roomNumber}`}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="tabular text-3xl font-semibold tracking-tight">{task.roomNumber}</p>
                  <p className="text-sm text-muted capitalize">{task.kind === 'turnaround' ? 'Checkout clean' : task.kind === 'stayover' ? 'Stayover service' : 'Reception request'}</p>
                  {task.notes && <p className="mt-1 text-sm">{task.notes}</p>}
                </div>
                <div className="flex flex-col items-end gap-1">
                  {task.priority === 'urgent' && <Badge tone="danger">Urgent</Badge>}
                  <Badge tone={task.status === 'cleaning' ? 'warning' : task.status === 'clean' ? 'info' : 'neutral'}>{step?.help ?? task.status}</Badge>
                </div>
              </div>
              <div className="mt-4 flex flex-col gap-2">
                {needsAccept && (
                  <Button size="lg" className="w-full" loading={accept.isPending && accept.variables?.id === task.id} onClick={() => accept.mutate(task)}>
                    <Check aria-hidden className="size-5" /> Accept this room
                  </Button>
                )}
                {step && allowed && (
                  <Button size="lg" variant="primary" className="w-full" loading={advance.isPending && advance.variables?.task.id === task.id} onClick={() => advance.mutate({ task, status: step.status })}>
                    {step.label}
                  </Button>
                )}
                {step && !allowed && <p className="text-center text-sm text-muted">A supervisor will inspect this room.</p>}
              </div>
            </article>
          );
        })}
      </main>
    </div>
  );
}
