'use client';

import type { MovementRow, TodayView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Loading, Notice, PageHeader, Stat, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, AlertTriangle, ChevronRight, CircleDollarSign, Info } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError, errorMessage } from '@/lib/api';
import { CONDITION_LABEL, CONDITION_TONE, dateLabel, money, SOURCE_LABEL, STATUS_LABEL, STATUS_TONE } from '@/lib/format';
import { useSession } from '@/lib/session';

const SEVERITY = {
  critical: { Icon: AlertOctagon, cls: 'text-danger', label: 'Critical' },
  urgent: { Icon: AlertTriangle, cls: 'text-warning', label: 'Urgent' },
  warning: { Icon: AlertTriangle, cls: 'text-warning', label: 'Check' },
  info: { Icon: CircleDollarSign, cls: 'text-muted', label: 'To collect' },
} as const;

function NeedsAttention({ data }: { data: TodayView }) {
  return (
    <Card>
      <CardHeader title="Needs attention" description={data.attention.length ? 'Most urgent first' : undefined} />
      {data.attention.length === 0 ? (
        <EmptyState title="Nothing needs you right now">Arrivals, rooms, money and channels are all in order.</EmptyState>
      ) : (
        <ul>
          {data.attention.map((item, i) => {
            const { Icon, cls, label } = SEVERITY[item.severity];
            return (
              <li key={`${item.kind}-${i}`} className="border-b border-line/70 last:border-b-0">
                <Link href={item.href} className="flex items-center gap-3 px-4 py-3 transition-colors duration-[var(--duration-fast)] hover:bg-canvas">
                  <Icon aria-hidden className={clsx('size-4 shrink-0', cls)} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{item.title}</span>
                    <span className="block text-xs text-muted">{item.detail}</span>
                  </span>
                  <span className="sr-only">{label}</span>
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function Movement({ title, rows, kind, currency, onError }: { title: string; rows: MovementRow[]; kind: 'arrival' | 'departure'; currency: string; onError: (message: string) => void }) {
  const { base, can } = useSession();
  const client = useQueryClient();
  const checkIn = useMutation({
    mutationFn: (r: MovementRow) => api(`${base}/reservations/${r.reservationId}/check-in`, { body: { expectedVersion: r.version } }),
    onSuccess: () => client.invalidateQueries(),
    onError: (e) => onError(e instanceof ApiError && e.code === 'room_not_ready' ? `${errorMessage(e)}. Open the booking to override or move the guest.` : errorMessage(e)),
  });
  const pending = rows.filter((r) => (kind === 'arrival' ? r.status === 'confirmed' : r.status === 'checked_in'));
  return (
    <Card>
      <CardHeader title={title} description={`${pending.length} waiting, ${rows.length - pending.length} done`} />
      {rows.length === 0 ? (
        <EmptyState title={kind === 'arrival' ? 'No arrivals today' : 'No departures today'} />
      ) : (
        <ul>
          {rows.map((r) => (
            <li key={r.reservationId} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line/70 px-4 py-2.5 last:border-b-0">
              <div className="min-w-0 flex-1 basis-48">
                <Link href={`/reservations/${r.reservationId}`} className="text-sm font-medium hover:underline">
                  {r.guestName}
                </Link>
                <p className="text-xs text-muted">
                  {r.rooms.length ? `Room ${r.rooms.join(', ')}` : 'No room yet'} · {SOURCE_LABEL[r.source] ?? r.source}
                  {r.balanceMinor > 0 && <span className="tabular font-medium text-warning"> · {money(r.balanceMinor, currency)} due</span>}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {kind === 'arrival' && r.status === 'confirmed' && !r.roomReady && r.rooms.length > 0 && <Badge tone="warning">Room not ready</Badge>}
                <Badge tone={STATUS_TONE[r.status as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[r.status] ?? r.status}</Badge>
                {kind === 'arrival' && r.status === 'confirmed' && can('reservation.check_in') && (
                  <Button size="sm" variant="primary" loading={checkIn.isPending && checkIn.variables?.reservationId === r.reservationId} onClick={() => checkIn.mutate(r)}>
                    Check in
                  </Button>
                )}
                {kind === 'departure' && r.status === 'checked_in' && can('reservation.check_out') && (
                  <Link href={`/reservations/${r.reservationId}?action=checkout`} className="inline-flex h-8 items-center rounded-[var(--radius-control)] bg-primary px-3 text-[13px] font-medium text-white hover:bg-primary-hover">
                    Check out
                  </Link>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RoomReadiness({ data }: { data: TodayView }) {
  const { readiness } = data.rooms;
  const items = (['ready', 'clean', 'cleaning', 'dirty'] as const).map((k) => ({ key: k, value: readiness[k] }));
  const total = items.reduce((s, i) => s + i.value, 0) || 1;
  const BAR = { ready: 'bg-success', clean: 'bg-info', cleaning: 'bg-brass', dirty: 'bg-danger' };
  return (
    <Card>
      <CardHeader title="Room readiness" action={<Link href="/operations" className="text-xs font-medium text-primary hover:underline">Housekeeping</Link>} />
      <div className="p-4">
        <div className="flex h-2.5 overflow-hidden rounded-full bg-subtle" aria-hidden>
          {items.map((i) => i.value > 0 && <div key={i.key} className={BAR[i.key]} style={{ width: `${(i.value / total) * 100}%` }} />)}
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          {items.map((i) => (
            <div key={i.key} className="flex items-center justify-between gap-2">
              <dt className="flex items-center gap-1.5 text-muted">
                <span aria-hidden className={clsx('inline-block size-2 rounded-full', BAR[i.key])} />
                {CONDITION_LABEL[i.key]}
              </dt>
              <dd className="tabular font-medium">
                <Badge tone={CONDITION_TONE[i.key]} className="tabular">{i.value}</Badge>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </Card>
  );
}

export default function TodayPage() {
  const { base, can, propertyId } = useSession();
  const [actionError, setActionError] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['today', propertyId], queryFn: () => api<TodayView>(`${base}/today`), refetchInterval: 5_000, enabled: can('reservation.read') });

  if (query.isPending) return <Card><Loading label="Loading today" rows={8} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const data = query.data;
  const currency = data.property.currency;
  const arrivalsWaiting = data.arrivals.filter((a) => a.status === 'confirmed').length;
  const departuresWaiting = data.departures.filter((a) => a.status === 'checked_in').length;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title="Today"
        description={
          <>
            Business date {dateLabel(data.businessDate)}
            {data.lastClosedDate ? ` · last closed ${dateLabel(data.lastClosedDate)}` : ''}
          </>
        }
        action={can('day_close.read') && <Link href="/finance/day-close" className="inline-flex h-10 items-center rounded-[var(--radius-control)] border border-line-strong bg-surface px-4 text-sm font-medium hover:bg-subtle">Close the day</Link>}
      />
      {actionError && <Notice tone="error" action={<Button size="sm" variant="ghost" onClick={() => setActionError(null)}>Dismiss</Button>}>{actionError}</Notice>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Rooms occupied" value={`${data.rooms.occupied} of ${data.rooms.total}`} sub={`${data.rooms.available} left to sell tonight${data.rooms.outOfOrder ? `, ${data.rooms.outOfOrder} out of order` : ''}`} href="/calendar" />
        <Stat label="Arrivals" value={data.arrivals.length} sub={`${arrivalsWaiting} still to check in`} href="#arrivals" />
        <Stat label="Departures" value={data.departures.length} sub={`${departuresWaiting} still to check out`} href="#departures" />
        <Stat label="Collections due" value={money(data.collectionsDueMinor, currency)} sub="Posted charges not yet paid" href="/finance/balances" tone={data.collectionsDueMinor > 0 ? 'warning' : undefined} />
      </div>
      <NeedsAttention data={data} />
      <div className="grid gap-4 lg:grid-cols-2">
        <div id="arrivals" className="scroll-mt-20">
          <Movement title="Arrivals" rows={data.arrivals} kind="arrival" currency={currency} onError={setActionError} />
        </div>
        <div id="departures" className="scroll-mt-20">
          <Movement title="Departures" rows={data.departures} kind="departure" currency={currency} onError={setActionError} />
        </div>
      </div>
      <RoomReadiness data={data} />
      {data.connections.some((c) => c.simulated) && (
        <p className="flex items-center gap-1.5 text-xs text-muted">
          <Info aria-hidden className="size-3.5" />
          Channel connections here are simulated. No live OTA is connected.
        </p>
      )}
    </div>
  );
}
