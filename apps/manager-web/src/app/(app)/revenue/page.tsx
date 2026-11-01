'use client';

import { addDays } from '@stayops/domain';
import type { BulkPreview, PropertyCatalog, RateCell, RecommendationView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, LockOpen } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import { api, ApiError, errorMessage, newKey } from '@/lib/api';
import { dateShort, dayNumber, money, parseRupees, rupeesInput, weekday } from '@/lib/format';
import { useSession } from '@/lib/session';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export default function RevenuePage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const today = property.businessDate;
  const [start, setStart] = useState(today);
  const days = 14;
  const end = addDays(start, days);
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });
  const [planId, setPlanId] = useState('');
  const activePlan = planId || catalog.data?.ratePlans[0]?.id || '';
  const rates = useQuery({ queryKey: ['rates', propertyId, start, end], queryFn: () => api<RateCell[]>(`${base}/rates?from=${start}&to=${end}`), placeholderData: (prev) => prev });
  const dates = useMemo(() => Array.from({ length: days }, (_, i) => addDays(start, i)), [start]);
  const c = property.currency;

  const grid = useMemo(() => {
    const map = new Map<string, RateCell>();
    for (const cell of rates.data ?? []) if (cell.ratePlanId === activePlan) map.set(`${cell.roomTypeId}:${cell.stayDate}`, cell);
    return map;
  }, [rates.data, activePlan]);

  const [editing, setEditing] = useState<{ cell: RateCell; value: string } | null>(null);
  const [cellError, setCellError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: ({ cell, amountMinor }: { cell: RateCell; amountMinor: number }) => api(`${base}/rates/${cell.id}`, { body: { expectedVersion: cell.version, amountMinor } }),
    onSuccess: () => {
      setEditing(null);
      setCellError(null);
      return client.invalidateQueries({ queryKey: ['rates', propertyId] });
    },
    onError: (e) => setCellError(errorMessage(e)),
  });
  const lock = useMutation({
    mutationFn: (cell: RateCell) => api(`${base}/rates/${cell.id}/lock`, { body: { locked: !cell.locked } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['rates', propertyId] }),
    onError: (e) => setCellError(errorMessage(e)),
  });
  const plan = catalog.data?.ratePlans.find((p) => p.id === activePlan);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader title="Revenue" description="Change prices with an exact preview. Reservations already made keep the price they were booked at." />
      <Card>
        <CardHeader
          title="Rates"
          description={plan?.protected ? `${plan.name} is a protected rate. Bulk changes and rules skip it.` : 'Select a price to edit it. Lock a date to keep it out of bulk changes and rules.'}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <label>
                <span className="sr-only">Rate plan</span>
                <Select className="h-8 w-44 text-[13px]" value={activePlan} onChange={(e) => setPlanId(e.target.value)}>
                  {catalog.data?.ratePlans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
              </label>
              <Button size="sm" aria-label="Earlier dates" onClick={() => setStart(addDays(start, -days))}>Earlier</Button>
              <Button size="sm" aria-label="Later dates" onClick={() => setStart(addDays(start, days))}>Later</Button>
            </div>
          }
        />
        {cellError && <Notice tone="error" className="m-3">{cellError}</Notice>}
        {(rates.isPending || catalog.isPending) && <Loading rows={5} />}
        {rates.isError && <ErrorState message={errorMessage(rates.error)} onRetry={() => rates.refetch()} />}
        {rates.data && catalog.data && (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">Nightly rates by room type</caption>
              <thead>
                <tr>
                  <th scope="col" className="sticky left-0 z-10 min-w-36 border-b border-line bg-surface px-3 py-2 text-left text-xs font-medium text-muted">Room type</th>
                  {dates.map((d) => (
                    <th key={d} scope="col" className={clsx('min-w-[76px] border-b border-line px-1 py-2 text-center', ['Fri', 'Sat'].includes(weekday(d)) && 'bg-canvas')}>
                      <span className="block text-[11px] font-normal text-muted">{weekday(d)}</span>
                      <span className="tabular block text-sm font-medium">{dayNumber(d)}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {catalog.data.roomTypes.map((t) => (
                  <tr key={t.id}>
                    <th scope="row" className="sticky left-0 z-10 border-b border-line/70 bg-surface px-3 py-1.5 text-left text-[13px] font-medium">{t.name}</th>
                    {dates.map((d) => {
                      const cell = grid.get(`${t.id}:${d}`);
                      if (!cell) return <td key={d} className="border-b border-line/70 px-1 text-center text-xs text-muted">No rate</td>;
                      const isEditing = editing?.cell.id === cell.id;
                      return (
                        <td key={d} className={clsx('border-b border-line/70 px-1 py-1 text-center', ['Fri', 'Sat'].includes(weekday(d)) && 'bg-canvas')}>
                          {isEditing ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                const amountMinor = parseRupees(editing.value);
                                if (!amountMinor) return setCellError('Enter a price like 3500');
                                save.mutate({ cell, amountMinor });
                              }}
                            >
                              <input aria-label={`Price for ${t.name} on ${dateShort(d)}`} autoFocus inputMode="decimal" value={editing.value} onChange={(e) => setEditing({ cell, value: e.target.value })} onBlur={() => !save.isPending && setEditing(null)} onKeyDown={(e) => e.key === 'Escape' && setEditing(null)} className="tabular h-8 w-[68px] rounded-md border border-primary px-1 text-center text-[13px]" />
                            </form>
                          ) : (
                            <span className="flex flex-col items-center gap-0.5">
                              <button type="button" disabled={!can('pricing.commit') || plan?.protected} onClick={() => setEditing({ cell, value: rupeesInput(cell.amountMinor) })} className="tabular min-h-6 rounded px-1 text-[13px] font-medium enabled:hover:bg-subtle" aria-label={`Edit price for ${t.name} on ${dateShort(d)}, currently ${money(cell.amountMinor, c)}`}>
                                {(cell.amountMinor / 100).toLocaleString('en-IN')}
                              </button>
                              {can('pricing.commit') && (
                                <button type="button" onClick={() => lock.mutate(cell)} aria-pressed={cell.locked} aria-label={`${cell.locked ? 'Unlock' : 'Lock'} ${t.name} on ${dateShort(d)}`} className={clsx('flex size-6 items-center justify-center rounded', cell.locked ? 'text-brass-ink' : 'text-line-strong hover:text-muted')}>
                                  {cell.locked ? <Lock aria-hidden className="size-3" /> : <LockOpen aria-hidden className="size-3" />}
                                </button>
                              )}
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {can('pricing.commit') && catalog.data && <BulkEditor catalog={catalog.data} />}
      {catalog.data && <Recommendations catalog={catalog.data} />}
      <Card>
        <CardHeader title="Group and corporate pricing" />
        <p className="p-4 text-sm text-muted">Corporate contract rates are protected from bulk changes. Groups get a rate of their own in <Link className="font-medium text-primary underline" href="/reservations/groups">Group blocks</Link>, which never touches public rates.</p>
      </Card>
    </div>
  );
}

function BulkEditor({ catalog }: { catalog: PropertyCatalog }) {
  const { base, property } = useSession();
  const client = useQueryClient();
  const c = property.currency;
  const [from, setFrom] = useState(addDays(property.businessDate, 7));
  const [to, setTo] = useState(addDays(property.businessDate, 14));
  const [typeIds, setTypeIds] = useState<string[]>([]);
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [minOccupancy, setMinOccupancy] = useState('');
  const [mode, setMode] = useState<'percent' | 'add' | 'set'>('percent');
  const [value, setValue] = useState('');
  const planId = catalog.ratePlans.find((p) => p.kind === 'public')?.id;
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [committed, setCommitted] = useState<{ batchId: string; applied: number } | null>(null);
  const [undone, setUndone] = useState<{ restored: number; conflicts: Array<{ stayDate: string }> } | null>(null);
  const commitKey = useRef(newKey());

  const operation = useMemo(() => {
    const n = Number(value);
    if (!value || Number.isNaN(n)) return null;
    if (mode === 'percent') return { type: 'percent' as const, bp: Math.round(n * 100) };
    const minor = Math.round(n * 100);
    return mode === 'add' ? { type: 'add' as const, valueMinor: minor } : minor > 0 ? { type: 'set' as const, valueMinor: minor } : null;
  }, [mode, value]);

  const previewMutation = useMutation({
    mutationFn: () =>
      api<BulkPreview>(`${base}/pricing/preview`, {
        body: {
          scope: { from, to, roomTypeIds: typeIds.length ? typeIds : undefined, ratePlanIds: planId ? [planId] : undefined, weekdays: weekdays.length ? weekdays : undefined, minOccupancyBp: minOccupancy ? Math.round(Number(minOccupancy) * 100) : undefined },
          operation,
        },
      }),
    onSuccess: (p) => {
      setPreview(p);
      setCommitted(null);
      setUndone(null);
      commitKey.current = newKey();
    },
  });
  const commit = useMutation({
    mutationFn: () => api<{ batchId: string; applied: number }>(`${base}/pricing/batches/${preview?.batchId}/commit`, { body: { idempotencyKey: commitKey.current } }),
    onSuccess: (r) => {
      setCommitted(r);
      setPreview(null);
      return client.invalidateQueries({ queryKey: ['rates'] });
    },
    onError: (e) => {
      if (e instanceof ApiError && (e.code === 'stale_preview' || e.code === 'preview_expired')) setPreview(null);
    },
  });
  const undo = useMutation({
    mutationFn: () => api<{ restored: number; conflicts: Array<{ stayDate: string }> }>(`${base}/pricing/batches/${committed?.batchId}/rollback`, { body: { idempotencyKey: newKey() } }),
    onSuccess: (r) => {
      setUndone(r);
      setCommitted(null);
      return client.invalidateQueries({ queryKey: ['rates'] });
    },
  });

  const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  const typeName = (id: string) => catalog.roomTypes.find((t) => t.id === id)?.name ?? id;

  return (
    <Card>
      <CardHeader title="Change many prices" description="Applies to the public rate. See every change before it happens. Applying twice never compounds." />
      <div className="flex flex-col gap-4 p-4">
        {previewMutation.isError && <Notice tone="error">{errorMessage(previewMutation.error)}</Notice>}
        {commit.isError && <Notice tone="error" title="Nothing was changed">{errorMessage(commit.error)}</Notice>}
        {undo.isError && <Notice tone="error">{errorMessage(undo.error)}</Notice>}
        {committed && (
          <Notice tone="success" title={`${committed.applied} prices changed`} action={<Button size="sm" loading={undo.isPending} onClick={() => undo.mutate()}>Undo</Button>}>
            Channel updates are queued. Watch their progress in Channels.
          </Notice>
        )}
        {undone && (
          <Notice tone={undone.conflicts.length ? 'warning' : 'success'} title={`${undone.restored} prices restored`}>
            {undone.conflicts.length > 0 && `${undone.conflicts.length} kept their newer price because someone edited them after this change: ${undone.conflicts.map((x) => dateShort(x.stayDate)).join(', ')}.`}
          </Notice>
        )}
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="From">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="To (not including)" error={to <= from ? 'Must be after From' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
          <Field label="Change">
            {(p) => (
              <Select {...p} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="percent">By a percentage</option>
                <option value="add">By a fixed amount (₹)</option>
                <option value="set">Set to a price (₹)</option>
              </Select>
            )}
          </Field>
          <Field label={mode === 'percent' ? 'Percent, use minus to reduce' : mode === 'add' ? 'Amount, use minus to reduce' : 'New price'} required>{(p) => <Input {...p} inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder={mode === 'percent' ? '10' : mode === 'add' ? '500' : '3500'} />}</Field>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          <fieldset>
            <legend className="mb-1 text-[13px] font-medium">Room types</legend>
            <div className="flex flex-wrap gap-1.5">
              {catalog.roomTypes.map((t) => <Chip key={t.id} on={typeIds.includes(t.id)} onClick={() => setTypeIds((l) => toggle(l, t.id))}>{t.name}</Chip>)}
            </div>
            <p className="mt-1 text-xs text-muted">{typeIds.length ? `${typeIds.length} selected` : 'All room types'}</p>
          </fieldset>
          <fieldset>
            <legend className="mb-1 text-[13px] font-medium">Days of the week</legend>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAYS.map((d, i) => <Chip key={d} on={weekdays.includes(i)} onClick={() => setWeekdays((l) => toggle(l, i))}>{d}</Chip>)}
            </div>
            <p className="mt-1 text-xs text-muted">{weekdays.length ? `${weekdays.length} selected` : 'Every day'}</p>
          </fieldset>
          <Field label="Only when occupancy is at least (%)" className="w-56" hint="Leave empty for any occupancy. This is not a guest-count supplement.">{(p) => <Input {...p} inputMode="numeric" value={minOccupancy} onChange={(e) => setMinOccupancy(e.target.value)} />}</Field>
        </div>
        <div>
          <Button variant="primary" loading={previewMutation.isPending} disabled={!operation || to <= from} onClick={() => previewMutation.mutate()}>Preview changes</Button>
        </div>

        {preview && (
          <div className="rounded-[var(--radius-control)] border border-primary/40 bg-primary-tint/40 p-3">
            <p className="text-sm font-semibold">{preview.summary.willChange} prices will change</p>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              <li><Badge>{preview.summary.selected} selected</Badge></li>
              {preview.summary.noChange > 0 && <li><Badge>{preview.summary.noChange} already at that price</Badge></li>}
              {preview.summary.excludedLocked > 0 && <li><Badge tone="brass">{preview.summary.excludedLocked} locked, skipped</Badge></li>}
              {preview.summary.excludedProtected > 0 && <li><Badge tone="brass">{preview.summary.excludedProtected} protected, skipped</Badge></li>}
              {preview.summary.clampedFloor > 0 && <li><Badge tone="warning">{preview.summary.clampedFloor} held at the floor</Badge></li>}
              {preview.summary.clampedCeiling > 0 && <li><Badge tone="warning">{preview.summary.clampedCeiling} held at the ceiling</Badge></li>}
              <li><Badge tone="info">{preview.summary.estimatedPublicationCells} channel updates to send</Badge></li>
            </ul>
            {preview.cells.length > 0 && (
              <div className="mt-3 max-h-64 overflow-y-auto rounded-md border border-line bg-surface">
                <Table caption="Price changes to apply">
                  <thead><tr><Th>Date</Th><Th>Room type</Th><Th align="right">Now</Th><Th align="right">After</Th><Th /></tr></thead>
                  <tbody>
                    {preview.cells.slice(0, 100).map((x) => (
                      <tr key={x.rateDayId}>
                        <Td>{weekday(x.stayDate)}, {dateShort(x.stayDate)}</Td>
                        <Td>{typeName(x.roomTypeId)}</Td>
                        <Td align="right" className="text-muted">{money(x.beforeMinor, c)}</Td>
                        <Td align="right" className="font-medium">{money(x.afterMinor, c)}</Td>
                        <Td>{x.clamped && <Badge tone="warning">{x.clamped}</Badge>}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
            {preview.truncated && <p className="mt-2 text-xs text-muted">Showing the first {preview.cells.length} changes.</p>}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="primary" loading={commit.isPending} disabled={preview.summary.willChange === 0} onClick={() => commit.mutate()}>Apply {preview.summary.willChange} changes</Button>
              <Button variant="ghost" onClick={() => setPreview(null)}>Discard</Button>
              <span className="text-xs text-muted">This preview expires in 30 minutes. If a price changes first, you will be asked to preview again.</span>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={clsx('h-8 rounded-md border px-2.5 text-[13px]', on ? 'border-primary bg-primary-tint font-medium text-primary' : 'border-line-strong bg-surface hover:bg-subtle')}>
      {children}
    </button>
  );
}

function Recommendations({ catalog }: { catalog: PropertyCatalog }) {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const c = property.currency;
  const query = useQuery({ queryKey: ['recommendations', propertyId], queryFn: () => api<RecommendationView[]>(`${base}/pricing/recommendations`) });
  const [selected, setSelected] = useState<string[]>([]);
  const approve = useMutation({
    mutationFn: () => api<{ applied: number; skipped: number }>(`${base}/pricing/recommendations/approve`, { body: { ids: selected, idempotencyKey: newKey() } }),
    onSuccess: () => {
      setSelected([]);
      return client.invalidateQueries();
    },
  });
  const rows = query.data ?? [];
  const typeName = (id: string) => catalog.roomTypes.find((t) => t.id === id)?.name ?? id;
  return (
    <Card>
      <CardHeader title="Pricing suggestions" description="From your own weekday, season, verified event and occupancy rules. These are rules, not a trained AI model. Nothing changes until you approve it." action={<Badge tone="brass">Rule-based</Badge>} />
      {query.isPending && <Loading rows={3} />}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && rows.length === 0 && <EmptyState title="No suggestions waiting">Prices already match your rules for the dates reviewed.</EmptyState>}
      {rows.length > 0 && (
        <>
          {approve.isError && <Notice tone="error" className="m-3">{errorMessage(approve.error)}</Notice>}
          <div className="max-h-80 overflow-y-auto">
            <Table caption="Pricing suggestions">
              <thead>
                <tr>
                  <Th>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={selected.length === rows.length} onChange={(e) => setSelected(e.target.checked ? rows.map((r) => r.id) : [])} />
                      <span className="sr-only">Select all</span>
                    </label>
                  </Th>
                  <Th>Date</Th><Th>Room type</Th><Th>Why</Th><Th align="right">Now</Th><Th align="right">Suggested</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <Td>
                      <input type="checkbox" aria-label={`Select ${typeName(r.roomTypeId)} on ${dateShort(r.stayDate)}`} checked={selected.includes(r.id)} onChange={(e) => setSelected((l) => (e.target.checked ? [...l, r.id] : l.filter((x) => x !== r.id)))} />
                    </Td>
                    <Td className="whitespace-nowrap">{weekday(r.stayDate)}, {dateShort(r.stayDate)}</Td>
                    <Td>{typeName(r.roomTypeId)}</Td>
                    <Td className="text-xs text-muted">{r.reasons.filter((x) => (x.factorBp ?? 0) !== 10_000).map((x) => x.label).join(', ') || 'Base price'}</Td>
                    <Td align="right" className="text-muted">{money(r.currentMinor, c)}</Td>
                    <Td align="right" className="font-medium">{money(r.suggestedMinor, c)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          {can('pricing.commit') && (
            <div className="flex items-center justify-end gap-3 border-t border-line px-4 py-3">
              <span className="tabular text-sm text-muted">{selected.length} selected</span>
              <Button variant="primary" loading={approve.isPending} disabled={!selected.length} onClick={() => approve.mutate()}>Approve selected</Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
