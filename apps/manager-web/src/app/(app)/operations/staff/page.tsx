'use client';

import { addDays } from '@stayops/domain';
import type { AttendanceRow, PropertyCatalog } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ClockCard } from '@/components/clock-card';
import { api, errorMessage } from '@/lib/api';
import { dateShort, dateTime, timeOnly } from '@/lib/format';
import { useSession } from '@/lib/session';

const FLAG: Record<string, { label: string; tone: 'danger' | 'warning' }> = {
  missing_clock_out: { label: 'No clock-out', tone: 'danger' },
  missing_clock_in: { label: 'No clock-in', tone: 'danger' },
  no_punches: { label: 'No punches', tone: 'danger' },
  late: { label: 'Late', tone: 'warning' },
};

const hours = (minutes: number | null) => (minutes === null ? 'Unknown' : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`);

interface PendingCorrection {
  id: string;
  staffName: string;
  action: string;
  correctedAt: string;
  reason: string;
}

export default function StaffPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const [from, setFrom] = useState(addDays(property.businessDate, -6));
  const [to, setTo] = useState(addDays(property.businessDate, 1));
  const [scheduling, setScheduling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sheet = useQuery({ queryKey: ['attendance', propertyId, from, to], queryFn: () => api<AttendanceRow[]>(`${base}/attendance/sheet?from=${from}&to=${to}`), enabled: to > from });
  const pending = useQuery({ queryKey: ['corrections', propertyId], queryFn: () => api<PendingCorrection[]>(`${base}/attendance/corrections`), enabled: can('attendance.manage') });
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`${base}/attendance/corrections/${id}/decision`, { body: { approve } }),
    onSuccess: () => {
      setError(null);
      return client.invalidateQueries();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Staff" description="Who was here and when. This is a record of attendance, not a payroll calculation." action={can('attendance.manage') ? <Button variant="primary" onClick={() => setScheduling(true)}>Schedule a shift</Button> : undefined} />
      <ClockCard />
      {error && <Notice tone="error">{error}</Notice>}

      {pending.data && pending.data.length > 0 && (
        <Card>
          <CardHeader title="Corrections to decide" description="The original punches stay on record either way." />
          <ul className="divide-y divide-line/70">
            {pending.data.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <span>
                  <span className="font-medium">{c.staffName}</span>: clock {c.action} at {dateTime(c.correctedAt, property.timezone)}
                  <span className="block text-xs text-muted">{c.reason}</span>
                </span>
                <span className="flex gap-1.5">
                  <Button size="sm" onClick={() => decide.mutate({ id: c.id, approve: false })}>Reject</Button>
                  <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: c.id, approve: true })}>Approve</Button>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader
          title="Attendance"
          action={<a className="inline-flex h-9 items-center rounded-[var(--radius-control)] border border-line-strong bg-surface px-3 text-sm font-medium hover:bg-subtle" href={`/api${base}/attendance/sheet.csv?from=${from}&to=${to}`}>Export CSV</a>}
        />
        <div className="flex flex-wrap gap-3 border-b border-line p-4">
          <Field label="From">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="Until, not including" error={to <= from ? 'Must be after the start' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
        </div>
        {sheet.isPending && <Loading rows={5} />}
        {sheet.isError && <ErrorState message={errorMessage(sheet.error)} onRetry={() => sheet.refetch()} />}
        {sheet.data && sheet.data.length === 0 && <EmptyState title="No shifts or punches in these dates" />}
        {sheet.data && sheet.data.length > 0 && (
          <Table caption="Attendance by staff member and day">
            <thead><tr><Th>Staff</Th><Th>Day</Th><Th>Shift</Th><Th>In</Th><Th>Out</Th><Th align="right">Hours</Th><Th>Needs attention</Th></tr></thead>
            <tbody>
              {sheet.data.map((r) => (
                <tr key={`${r.membershipId}-${r.workDate}-${r.shiftId ?? ''}`}>
                  <Td className="font-medium">{r.staffName}</Td>
                  <Td className="whitespace-nowrap">{dateShort(r.workDate)}</Td>
                  <Td className="whitespace-nowrap text-muted">{r.scheduledStart && r.scheduledEnd ? `${timeOnly(r.scheduledStart, property.timezone)} to ${timeOnly(r.scheduledEnd, property.timezone)}` : 'None'}</Td>
                  <Td className="whitespace-nowrap">{r.firstIn ? timeOnly(r.firstIn, property.timezone) : '—'}</Td>
                  <Td className="whitespace-nowrap">{r.lastOut ? timeOnly(r.lastOut, property.timezone) : '—'}</Td>
                  <Td align="right" className="tabular">{hours(r.workedMinutes)}</Td>
                  <Td>
                    <span className="flex flex-wrap gap-1">
                      {[...new Set(r.flags)].map((f) => <Badge key={f} tone={FLAG[f]?.tone ?? 'warning'}>{FLAG[f]?.label ?? f}</Badge>)}
                      {r.corrected && <Badge>Corrected</Badge>}
                      {r.pendingCorrections > 0 && <Badge tone="info">Correction waiting</Badge>}
                    </span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {scheduling && <ScheduleDrawer onClose={() => setScheduling(false)} onDone={() => { void client.invalidateQueries(); setScheduling(false); }} />}
    </div>
  );
}

function ScheduleDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId, property } = useSession();
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });
  const staff = catalog.data?.staff ?? [];
  const [membershipId, setMembershipId] = useState('');
  const [startDate, setStartDate] = useState(property.businessDate);
  const [startTime, setStartTime] = useState('08:00');
  const [endTime, setEndTime] = useState('16:00');
  const who = membershipId || staff[0]?.membershipId || '';
  const mutation = useMutation({ mutationFn: () => api(`${base}/attendance/shifts`, { body: { membershipId: who, startDate, startTime, endTime } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Schedule a shift" description="An end time at or before the start means the shift finishes the next morning." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!who} onClick={() => mutation.mutate()}>Schedule</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Staff member">{(p) => <Select {...p} value={who} onChange={(e) => setMembershipId(e.target.value)}>{staff.map((s) => <option key={s.membershipId} value={s.membershipId}>{s.displayName}</option>)}</Select>}</Field>
        <Field label="Day it starts">{(p) => <Input {...p} type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Starts">{(p) => <Input {...p} type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />}</Field>
          <Field label="Ends">{(p) => <Input {...p} type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />}</Field>
        </div>
      </div>
    </Drawer>
  );
}
