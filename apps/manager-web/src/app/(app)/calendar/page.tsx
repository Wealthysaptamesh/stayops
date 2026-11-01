'use client';

import { addDays, overlaps } from '@stayops/domain';
import type { CalendarBar, CalendarView, PropertyCatalog } from '@stayops/services';
import { Badge, Button, Card, Drawer, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, SimulatedBadge, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronLeft, ChevronRight, Lock, Wrench } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useShell } from '@/components/shell';
import { api, ApiError, errorMessage } from '@/lib/api';
import { dateLabel, dateShort, dayNumber, money, SOURCE_LABEL, STATUS_LABEL, STATUS_TONE, weekday } from '@/lib/format';
import { useSession } from '@/lib/session';

const RANGES = [
  { days: 7, label: '7 days', cell: 112 },
  { days: 14, label: '14 days', cell: 72 },
  { days: 31, label: '31 days', cell: 52 },
] as const;

const SIDE_WIDTH = 176;
const ROW_HEIGHT = 44;
const TYPE_ROW_HEIGHT = 56;

type Row = { kind: 'type'; id: string; name: string; code: string } | { kind: 'room'; id: string; number: string; condition: string; roomTypeId: string };

const BAR_STYLE: Record<string, string> = {
  confirmed: 'bg-info-tint text-info border-info/40',
  held: 'bg-warning-tint text-warning border-warning/50 border-dashed',
  checked_in: 'bg-primary text-white border-primary',
  checked_out: 'bg-subtle text-muted border-line',
};

function barClass(bar: CalendarBar): string {
  if (bar.kind === 'maintenance') return 'bg-danger-tint text-danger border-danger/40';
  if (bar.kind === 'hold') return 'bg-brass-tint text-brass-ink border-brass border-dashed';
  return BAR_STYLE[bar.status ?? 'confirmed'] ?? BAR_STYLE.confirmed ?? '';
}

function barTitle(bar: CalendarBar): string {
  if (bar.kind === 'maintenance') return `Out of order: ${bar.label}`;
  if (bar.kind === 'hold') return 'Website checkout hold';
  // Starts with the visible text, so voice control users can say what they see.
  return `${bar.label} ${SOURCE_LABEL[bar.source ?? ''] ?? bar.source}, ${STATUS_LABEL[bar.status ?? ''] ?? bar.status}, ${dateShort(bar.from)} to ${dateShort(bar.to)}`;
}

export default function CalendarPage() {
  const { base, propertyId, property, can } = useSession();
  const { openNewBooking } = useShell();
  const [rangeIndex, setRangeIndex] = useState<0 | 1 | 2>(1);
  const range = RANGES[rangeIndex];
  const [start, setStart] = useState(() => addDays(property.businessDate, -1));
  const to = addDays(start, range.days);
  const [sources, setSources] = useState<string[]>([]);
  const [selectedBar, setSelectedBar] = useState<CalendarBar | null>(null);
  const [maintenanceFor, setMaintenanceFor] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['calendar', propertyId, start, to],
    queryFn: () => api<CalendarView>(`${base}/calendar?from=${start}&to=${to}`),
    refetchInterval: 5_000,
    placeholderData: (prev) => prev,
  });

  const rows = useMemo<Row[]>(() => {
    if (!query.data) return [];
    return query.data.roomTypes.flatMap<Row>((t) => [{ kind: 'type', id: t.id, name: t.name, code: t.code }, ...t.rooms.map<Row>((r) => ({ kind: 'room', id: r.id, number: r.number, condition: r.condition, roomTypeId: t.id }))]);
  }, [query.data]);

  const scroller = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (rows[i]?.kind === 'type' ? TYPE_ROW_HEIGHT : ROW_HEIGHT),
    overscan: 8,
  });

  const barsByRoom = useMemo(() => {
    const map = new Map<string, CalendarBar[]>();
    for (const bar of query.data?.bars ?? []) {
      if (sources.length && bar.kind === 'reservation' && !sources.includes(bar.source ?? '')) continue;
      const list = map.get(bar.roomId) ?? [];
      list.push(bar);
      map.set(bar.roomId, list);
    }
    return map;
  }, [query.data, sources]);

  // Keyboard path: arrow keys move across empty cells, Shift extends, Enter books. Dragging is never the only way.
  const [cursor, setCursor] = useState<{ room: string; date: string } | null>(null);
  const [selection, setSelection] = useState<{ room: string; from: string; to: string } | null>(null);
  const dragging = useRef(false);

  const dates = useMemo(() => query.data?.dates ?? [], [query.data]);
  const roomRows = useMemo(() => rows.filter((r): r is Extract<Row, { kind: 'room' }> => r.kind === 'room'), [rows]);

  const occupied = useCallback((room: string, date: string) => (barsByRoom.get(room) ?? []).some((b) => overlaps(b.from, b.to, date, addDays(date, 1))), [barsByRoom]);

  const beginBooking = useCallback(
    (room: string, from: string, until: string) => {
      setSelection(null);
      openNewBooking({ checkIn: from, checkOut: until, roomId: room });
    },
    [openNewBooking],
  );

  function onGridKey(e: KeyboardEvent<HTMLDivElement>) {
    if (!cursor) return;
    const roomIndex = roomRows.findIndex((r) => r.id === cursor.room);
    const dateIndex = dates.indexOf(cursor.date);
    const move = (r: number, d: number) => {
      e.preventDefault();
      const nextRoom = roomRows[Math.max(0, Math.min(roomRows.length - 1, roomIndex + r))];
      const nextDate = dates[Math.max(0, Math.min(dates.length - 1, dateIndex + d))];
      if (!nextRoom || !nextDate) return;
      if (e.shiftKey && d !== 0 && selection && nextRoom.id === selection.room) {
        setSelection({ ...selection, to: addDays(nextDate, 1) });
      } else if (e.shiftKey && d !== 0) {
        setSelection({ room: cursor.room, from: cursor.date, to: addDays(nextDate, 1) });
      } else {
        setSelection(null);
      }
      setCursor({ room: nextRoom.id, date: nextDate });
      const index = rows.findIndex((x) => x.id === nextRoom.id);
      if (index >= 0) virtual.scrollToIndex(index, { align: 'auto' });
    };
    if (e.key === 'ArrowRight') move(0, 1);
    else if (e.key === 'ArrowLeft') move(0, -1);
    else if (e.key === 'ArrowDown') move(1, 0);
    else if (e.key === 'ArrowUp') move(-1, 0);
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const bar = (barsByRoom.get(cursor.room) ?? []).find((b) => overlaps(b.from, b.to, cursor.date, addDays(cursor.date, 1)));
      if (bar) setSelectedBar(bar);
      else if (selection) beginBooking(selection.room, selection.from, selection.to);
      else if (can('reservation.create')) beginBooking(cursor.room, cursor.date, addDays(cursor.date, 1));
    } else if (e.key === 'Escape') {
      setSelection(null);
    }
  }

  useEffect(() => {
    if (cursor && !dates.includes(cursor.date)) setCursor(null);
  }, [cursor, dates]);

  useEffect(() => {
    const up = () => {
      if (!dragging.current) return;
      dragging.current = false;
      setSelection((sel) => {
        if (sel && can('reservation.create')) beginBooking(sel.room, sel.from, sel.to);
        return null;
      });
    };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, [beginBooking, can]);

  const data = query.data;
  const cellWidth = range.cell;
  const gridWidth = dates.length * cellWidth;
  const sourceOptions = ['walk_in', 'phone', 'whatsapp', 'ota', 'website', 'corporate'];

  const header = (
    <PageHeader
      title="Calendar"
      description={data ? `${dateShort(data.from)} to ${dateShort(addDays(data.to, -1))}` : undefined}
      action={
        <>
          {can('inventory.block') && (
            <Button size="sm" className="hidden md:inline-flex" onClick={() => setMaintenanceFor('')}>
              <Wrench aria-hidden className="size-3.5" />
              Block a room
            </Button>
          )}
          <div className="flex items-center gap-1">
            <Button size="sm" aria-label="Earlier dates" onClick={() => setStart(addDays(start, -range.days))}>
              <ChevronLeft aria-hidden className="size-4" />
            </Button>
            <Button size="sm" onClick={() => setStart(addDays(property.businessDate, -1))}>
              Today
            </Button>
            <Button size="sm" aria-label="Later dates" onClick={() => setStart(addDays(start, range.days))}>
              <ChevronRight aria-hidden className="size-4" />
            </Button>
          </div>
          <div role="group" aria-label="Range" className="hidden items-center overflow-hidden rounded-[var(--radius-control)] border border-line-strong md:inline-flex">
            {RANGES.map((r, i) => (
              <button key={r.days} type="button" aria-pressed={i === rangeIndex} onClick={() => setRangeIndex(i as 0 | 1 | 2)} className={clsx('h-8 px-3 text-[13px]', i === rangeIndex ? 'bg-primary font-medium text-white' : 'bg-surface hover:bg-subtle')}>
                {r.label}
              </button>
            ))}
          </div>
        </>
      }
    >
      <fieldset className="mt-2 hidden flex-wrap items-center gap-1.5 md:flex">
        <legend className="sr-only">Filter by booking source</legend>
        {sourceOptions.map((s) => {
          const on = sources.includes(s);
          return (
            <button key={s} type="button" aria-pressed={on} onClick={() => setSources((list) => (on ? list.filter((x) => x !== s) : [...list, s]))} className={clsx('rounded-md border px-2 py-0.5 text-xs', on ? 'border-primary bg-primary-tint font-medium text-primary' : 'border-line bg-surface text-muted hover:border-line-strong')}>
              {SOURCE_LABEL[s]}
            </button>
          );
        })}
      </fieldset>
    </PageHeader>
  );

  if (query.isPending) return <div>{header}<Card><Loading label="Loading calendar" rows={10} /></Card></div>;
  if (query.isError && !data) return <div>{header}<ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} /></div>;
  if (!data) return null;

  return (
    <div className="flex h-full flex-col">
      {header}
      {query.isError && <Notice tone="warning" className="mb-3">Showing the last good data. {errorMessage(query.error)}</Notice>}
      {data.unallocated.length > 0 && (
        <Notice tone="error" title="Bookings with no room secured" className="mb-3">
          <ul className="mt-1 flex flex-col gap-0.5">
            {data.unallocated.map((u) => (
              <li key={u.reservationId}>
                <Link className="underline" href={`/reservations/${u.reservationId}`}>
                  {u.guestName} ({u.code})
                </Link>{' '}
                {dateShort(u.checkIn)} to {dateShort(u.checkOut)}
              </li>
            ))}
          </ul>
        </Notice>
      )}

      {/* Phones get a readable agenda, not a squeezed grid. */}
      <div className="md:hidden">
        <Agenda data={data} onSelect={setSelectedBar} />
      </div>

      <Card as="div" className="hidden min-h-0 flex-1 overflow-hidden md:block">
        <div
          ref={scroller}
          role="grid"
          aria-label="Room calendar. Use arrow keys to move, Shift and arrow to select nights, Enter to book or open."
          aria-rowcount={rows.length + 1}
          tabIndex={0}
          onFocus={() => {
            if (!cursor && roomRows[0] && dates[0]) setCursor({ room: roomRows[0].id, date: addDays(property.businessDate, 0) >= dates[0] && dates.includes(property.businessDate) ? property.businessDate : dates[0] });
          }}
          onKeyDown={onGridKey}
          className="relative max-h-[calc(100dvh-14rem)] overflow-auto"
        >
          <div style={{ width: SIDE_WIDTH + gridWidth, minWidth: '100%' }}>
            <div role="row" className="sticky top-0 z-20 flex border-b border-line bg-surface">
              <div role="columnheader" className="sticky left-0 z-30 flex items-center border-r border-line bg-surface px-3 text-xs font-medium text-muted" style={{ width: SIDE_WIDTH, flex: 'none' }}>
                Rooms
              </div>
              {dates.map((d) => {
                const isToday = d === data.businessDate;
                const weekend = ['Fri', 'Sat'].includes(weekday(d));
                return (
                  <div key={d} role="columnheader" aria-label={dateLabel(d)} className={clsx('flex flex-col items-center border-r border-line/60 py-1.5', isToday && 'bg-primary-tint', weekend && !isToday && 'bg-canvas')} style={{ width: cellWidth, flex: 'none' }}>
                    <span className="text-[11px] text-muted">{weekday(d)}</span>
                    <span className={clsx('tabular text-sm', isToday ? 'font-semibold text-primary' : 'font-medium')}>{dayNumber(d)}</span>
                  </div>
                );
              })}
            </div>

            <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
              {virtual.getVirtualItems().map((v) => {
                const row = rows[v.index];
                if (!row) return null;
                if (row.kind === 'type') {
                  return (
                    <div key={row.id} role="row" className="absolute left-0 flex w-full border-b border-line bg-canvas" style={{ top: v.start, height: v.size }}>
                      <div role="rowheader" className="sticky left-0 z-10 flex items-center border-r border-line bg-canvas px-3" style={{ width: SIDE_WIDTH, flex: 'none' }}>
                        <span className="truncate text-[13px] font-semibold">{row.name}</span>
                      </div>
                      {dates.map((d) => {
                        const day = data.days[d]?.[row.id];
                        const rate = data.rates[row.id]?.[d];
                        const low = (day?.available ?? 0) <= 0;
                        return (
                          <div key={d} role="gridcell" className="flex flex-col items-center justify-center border-r border-line/60" style={{ width: cellWidth, flex: 'none' }}>
                            <span className={clsx('tabular text-xs font-medium', low ? 'text-danger' : 'text-ink')} title={`${day?.available ?? 0} of ${day?.capacity ?? 0} rooms left${day?.outOfOrder ? `, ${day.outOfOrder} out of order` : ''}`}>
                              {day?.available ?? 0}
                              <span className="sr-only"> rooms left</span>
                            </span>
                            {cellWidth >= 72 && rate !== undefined && <span className="tabular text-[11px] text-muted">{money(rate, property.currency).replace(/\.00$/, '')}</span>}
                          </div>
                        );
                      })}
                    </div>
                  );
                }
                const bars = barsByRoom.get(row.id) ?? [];
                return (
                  <div key={row.id} role="row" className="absolute left-0 flex w-full border-b border-line/70" style={{ top: v.start, height: v.size }}>
                    <div role="rowheader" className="sticky left-0 z-10 flex items-center justify-between gap-1 border-r border-line bg-surface px-3" style={{ width: SIDE_WIDTH, flex: 'none' }}>
                      <span className="tabular text-sm font-medium">{row.number}</span>
                      {row.condition !== 'ready' && <Badge tone={row.condition === 'dirty' ? 'danger' : 'warning'} className="px-1.5! py-0! text-[10px]!">{row.condition === 'dirty' ? 'Dirty' : row.condition === 'cleaning' ? 'Cleaning' : 'Inspect'}</Badge>}
                    </div>
                    <div role="none" className="relative flex" style={{ width: gridWidth, flex: 'none' }}>
                      {dates.map((d) => {
                        const taken = occupied(row.id, d);
                        const isCursor = cursor?.room === row.id && cursor.date === d;
                        const selected = selection?.room === row.id && d >= selection.from && d < selection.to;
                        return (
                          <div
                            key={d}
                            role="gridcell"
                            aria-selected={selected || isCursor}
                            aria-label={`Room ${row.number}, ${dateLabel(d)}, ${taken ? 'occupied' : 'available'}`}
                            onPointerDown={(e) => {
                              if (taken || !can('reservation.create') || e.button !== 0) return;
                              dragging.current = true;
                              setCursor({ room: row.id, date: d });
                              setSelection({ room: row.id, from: d, to: addDays(d, 1) });
                            }}
                            onPointerEnter={() => {
                              if (!dragging.current) return;
                              setSelection((sel) => (sel && sel.room === row.id && d >= sel.from ? { ...sel, to: addDays(d, 1) } : sel));
                            }}
                            className={clsx('border-r border-line/40', d === data.businessDate && 'bg-primary-tint/40', !taken && can('reservation.create') && 'cursor-cell hover:bg-subtle', selected && 'bg-primary-tint!', isCursor && 'outline-2 -outline-offset-2 outline-primary')}
                            style={{ width: cellWidth, flex: 'none' }}
                          />
                        );
                      })}
                      <div role="gridcell" className="pointer-events-none absolute inset-0">
                        {bars.map((bar) => {
                          const left = Math.max(0, dates.indexOf(bar.from)) * cellWidth;
                          const startIndex = dates.indexOf(bar.from);
                          const endIndex = bar.to > (dates.at(-1) as string) ? dates.length : dates.indexOf(bar.to);
                          const width = ((endIndex < 0 ? dates.length : endIndex) - Math.max(0, startIndex)) * cellWidth;
                          return (
                            <button
                              key={bar.id}
                              type="button"
                              tabIndex={-1}
                              title={barTitle(bar)}
                              aria-label={barTitle(bar)}
                              onClick={() => setSelectedBar(bar)}
                              className={clsx('pointer-events-auto absolute top-1 bottom-1 flex items-center gap-1 overflow-hidden rounded-md border px-1.5 text-left text-xs font-medium whitespace-nowrap transition-shadow duration-[var(--duration-fast)] hover:shadow-sm', barClass(bar))}
                              style={{ left: left + 1, width: Math.max(width - 2, 8) }}
                            >
                              {bar.assignmentFixed && bar.status !== 'checked_in' && <Lock aria-hidden className="size-3 shrink-0" />}
                              <span className="truncate">{bar.label}</span>{' '}
                              {width > 150 && bar.source && <span className="ml-auto shrink-0 text-[10px]">{SOURCE_LABEL[bar.source]}</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </Card>

      <Legend connections={data.connections.some((c) => c.simulated)} />

      <BookingDrawer bar={selectedBar} onClose={() => setSelectedBar(null)} />
      <MaintenanceDrawer roomId={maintenanceFor} onClose={() => setMaintenanceFor(null)} defaultFrom={property.businessDate} />
    </div>
  );
}

function Legend({ connections }: { connections: boolean }) {
  const items = [
    ['bg-info-tint border-info/40', 'Confirmed'],
    ['bg-primary border-primary', 'In house'],
    ['bg-subtle border-line', 'Checked out'],
    ['bg-brass-tint border-brass', 'Checkout hold'],
    ['bg-danger-tint border-danger/40', 'Out of order'],
  ] as const;
  return (
    <div className="mt-2 hidden flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted md:flex">
      {items.map(([cls, label]) => (
        <span key={label} className="flex items-center gap-1.5">
          <span aria-hidden className={clsx('inline-block h-3 w-5 rounded-sm border', cls)} />
          {label}
        </span>
      ))}
      <span className="flex items-center gap-1">
        <Lock aria-hidden className="size-3" /> Room promised to guest
      </span>
      {connections && <span className="ml-auto flex items-center gap-1.5">Channel data <SimulatedBadge /></span>}
    </div>
  );
}

function Agenda({ data, onSelect }: { data: CalendarView; onSelect: (bar: CalendarBar) => void }) {
  const rooms = new Map(data.roomTypes.flatMap((t) => t.rooms.map((r) => [r.id, r.number] as const)));
  const days = data.dates.filter((d) => d >= data.businessDate);
  return (
    <div className="flex flex-col gap-3">
      {days.map((d) => {
        const arriving = data.bars.filter((b) => b.kind === 'reservation' && b.from === d);
        const available = data.roomTypes.reduce((s, t) => s + (data.days[d]?.[t.id]?.available ?? 0), 0);
        return (
          <Card key={d}>
            <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
              <h2 className="text-sm font-semibold">
                {weekday(d)}, {dateShort(d)}
                {d === data.businessDate && <span className="ml-2 text-xs font-medium text-primary">Today</span>}
              </h2>
              <span className="tabular text-xs text-muted">{available} rooms left</span>
            </header>
            {arriving.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted">No arrivals</p>
            ) : (
              <ul>
                {arriving.map((b) => (
                  <li key={b.id} className="border-b border-line/70 last:border-b-0">
                    <button type="button" onClick={() => onSelect(b)} className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-2 text-left">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">{b.label}</span>
                        <span className="block text-xs text-muted">Room {rooms.get(b.roomId)} · {SOURCE_LABEL[b.source ?? ''] ?? ''}</span>
                      </span>
                      <Badge tone={STATUS_TONE[(b.status ?? 'confirmed') as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[b.status ?? ''] ?? b.status}</Badge>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        );
      })}
    </div>
  );
}

function BookingDrawer({ bar, onClose }: { bar: CalendarBar | null; onClose: () => void }) {
  const { base } = useSession();
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [bar]);
  const release = useMutation({
    mutationFn: (id: string) => api(`${base}/maintenance/${id}/release`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries();
      onClose();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  if (!bar) return null;
  const maintenanceId = bar.id.split(':')[0] as string;
  return (
    <Drawer open onOpenChange={(open) => !open && onClose()} title={bar.kind === 'reservation' ? bar.label : bar.kind === 'maintenance' ? 'Room out of order' : 'Checkout hold'} description={`${dateLabel(bar.from)} to ${dateLabel(bar.to)}`} width="max-w-md">
      <div className="flex flex-col gap-3 text-sm">
        {error && <Notice tone="error">{error}</Notice>}
        {bar.kind === 'reservation' && (
          <>
            <div className="flex flex-wrap gap-1.5">
              <Badge tone={STATUS_TONE[(bar.status ?? 'confirmed') as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[bar.status ?? ''] ?? bar.status}</Badge>
              <Badge>{SOURCE_LABEL[bar.source ?? ''] ?? bar.source}</Badge>
              {bar.assignmentFixed && <Badge tone="brass">Room promised</Badge>}
            </div>
            <p className="text-muted">Reservation {bar.code}</p>
            <Link href={`/reservations/${bar.reservationId}`} className="inline-flex h-10 items-center justify-center rounded-[var(--radius-control)] bg-primary px-4 text-sm font-medium text-white hover:bg-primary-hover">
              Open reservation
            </Link>
          </>
        )}
        {bar.kind === 'maintenance' && (
          <>
            <p>{bar.label}</p>
            <p className="text-muted">Blocked rooms are removed from what can be sold and from the occupancy denominator.</p>
            <Button loading={release.isPending} onClick={() => release.mutate(maintenanceId)}>
              Release this room
            </Button>
          </>
        )}
        {bar.kind === 'hold' && <p className="text-muted">A website guest is paying. If the hold expires, this room becomes available again.</p>}
      </div>
    </Drawer>
  );
}

function MaintenanceDrawer({ roomId, onClose, defaultFrom }: { roomId: string | null; onClose: () => void; defaultFrom: string }) {
  const { base, propertyId } = useSession();
  const client = useQueryClient();
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`), enabled: Boolean(roomId) });
  const [from, setFrom] = useState(defaultFrom);
  const [to, setTo] = useState(addDays(defaultFrom, 1));
  const [reason, setReason] = useState('');
  const [selectedRoom, setSelectedRoom] = useState('');
  const room = selectedRoom || catalog.data?.rooms[0]?.id || '';
  const create = useMutation({
    mutationFn: () => api(`${base}/maintenance`, { body: { roomId: room, from, to, reason } }),
    onSuccess: () => {
      void client.invalidateQueries();
      setReason('');
      onClose();
    },
  });
  if (roomId === null) return null;
  return (
    <Drawer
      open
      onOpenChange={(open) => !open && onClose()}
      title="Block a room"
      description="Out-of-order rooms stop being sold on these dates. A flexible booking is moved to another room automatically."
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!reason.trim() || to <= from || !room} onClick={() => create.mutate()}>Block room</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {create.isError && <Notice tone="error">{create.error instanceof ApiError ? create.error.message : errorMessage(create.error)}</Notice>}
        <Field label="Room" required>{(p) => <Select {...p} value={room} onChange={(e) => setSelectedRoom(e.target.value)}>{catalog.data?.rooms.map((r) => <option key={r.id} value={r.id}>Room {r.number}</option>)}</Select>}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="Until (not including)" error={to <= from ? 'Must be after the start' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
        </div>
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Air conditioner repair" />}</Field>
      </div>
    </Drawer>
  );
}
