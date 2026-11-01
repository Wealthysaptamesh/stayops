'use client';

import { instantInZone } from '@stayops/domain';
import { Button, Drawer, Field, Input, Notice, Select } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateTime, timeOnly } from '@/lib/format';
import { useSession } from '@/lib/session';

interface MyAttendance {
  clockedIn: boolean;
  since: string | null;
  missedClockOut: string | null;
  punches: Array<{ id: string; action: 'in' | 'out'; at: string }>;
}

/** Clock in or out as yourself. The person comes from the session, so nobody can punch for anyone else here. */
export function ClockCard({ large }: { large?: boolean }) {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const [correcting, setCorrecting] = useState(false);
  const me = useQuery({ queryKey: ['attendance-me', propertyId], queryFn: () => api<MyAttendance>(`${base}/attendance/me`), enabled: can('attendance.self') });
  const punch = useMutation({
    mutationFn: (action: 'in' | 'out') => api(`${base}/attendance/punch`, { body: { action } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['attendance-me', propertyId] }),
  });
  if (!can('attendance.self')) return null;
  const data = me.data;
  const clockedIn = data?.clockedIn ?? false;
  const last = data?.punches[0];
  return (
    <section aria-label="My attendance" className="rounded-[var(--radius-card)] border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold">{clockedIn && data?.since ? `Clocked in since ${timeOnly(data.since, property.timezone)}` : 'Not clocked in'}</p>
          <p className="text-xs text-muted">{last ? `Last punch: ${last.action === 'in' ? 'in' : 'out'}, ${dateTime(last.at, property.timezone)}` : 'No punches yet'}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size={large ? 'md' : 'sm'} onClick={() => setCorrecting(true)}>Something wrong?</Button>
          <Button variant="primary" size={large ? 'lg' : 'md'} loading={punch.isPending} disabled={me.isPending} onClick={() => punch.mutate(clockedIn ? 'out' : 'in')}>{clockedIn ? 'Clock out' : 'Clock in'}</Button>
        </div>
      </div>
      {data?.missedClockOut && <Notice tone="warning" className="mt-3" title="You did not clock out last time">Your clock-in from {dateTime(data.missedClockOut, property.timezone)} has no clock-out. Ask for a correction so your hours can be counted.</Notice>}
      {punch.isError && <Notice tone="error" className="mt-3" title="Punch not recorded">{errorMessage(punch.error)}</Notice>}
      {correcting && <CorrectionDrawer onClose={() => setCorrecting(false)} />}
    </section>
  );
}

function CorrectionDrawer({ onClose }: { onClose: () => void }) {
  const { base, property } = useSession();
  const client = useQueryClient();
  const [action, setAction] = useState<'in' | 'out'>('out');
  const [when, setWhen] = useState('');
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => api(`${base}/attendance/corrections`, { body: { action, correctedAt: instantInZone(when.slice(0, 10), when.slice(11, 16), property.timezone).toISOString(), reason } }),
    onSuccess: () => {
      void client.invalidateQueries();
      onClose();
    },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Ask for a correction" description="Your original punches stay on record. A manager approves this before your hours change." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!when || !reason.trim()} onClick={() => mutation.mutate()}>Send for approval</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="What should be recorded">{(p) => <Select {...p} value={action} onChange={(e) => setAction(e.target.value as 'in' | 'out')}><option value="in">Clock in</option><option value="out">Clock out</option></Select>}</Field>
        <Field label="Date and time" required hint={`Hotel time, ${property.timezone}`}>{(p) => <Input {...p} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />}</Field>
        <Field label="What happened" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}
