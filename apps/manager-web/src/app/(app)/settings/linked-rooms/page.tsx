'use client';

import { addDays } from '@stayops/domain';
import type { LinkedProductView, ProductAvailability, PropertyCatalog } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateLabel } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Overview {
  enabled: boolean;
  products: LinkedProductView[];
  entireOnly: Array<{ id: string; from: string; to: string; reason: string; productName: string }>;
}

const REASON: Record<string, string> = { reservation: 'booked', hold: 'on hold', maintenance: 'out of order', group: 'held for a group' };

export default function LinkedRoomsPage() {
  const { base, propertyId, can } = useSession();
  const client = useQueryClient();
  const overview = useQuery({ queryKey: ['linked-rooms', propertyId], queryFn: () => api<Overview>(`${base}/linked-rooms`) });
  const [dialog, setDialog] = useState<'product' | 'entire' | { lift: Overview['entireOnly'][number] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const configure = can('inventory.configure');
  const refresh = () => client.invalidateQueries();
  const failed = (e: unknown) => setError(errorMessage(e));
  const toggle = useMutation({ mutationFn: (enabled: boolean) => api(`${base}/linked-rooms/enabled`, { body: { enabled } }), onSuccess: () => { setError(null); return refresh(); }, onError: failed });
  const retire = useMutation({ mutationFn: (id: string) => api(`${base}/linked-rooms/products/${id}/retire`, { method: 'POST' }), onSuccess: () => { setError(null); return refresh(); }, onError: failed });
  const done = () => { void refresh(); setDialog(null); };
  const data = overview.data;
  const wholes = data?.products.filter((p) => p.kind === 'buyout') ?? [];

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Linked rooms" description="Sell the same physical rooms singly, in sets, or as the whole property. Every product shares the same rooms, so one sale closes whatever overlaps it." />
      {error && <Notice tone="error">{error}</Notice>}
      {overview.isPending && <Card><Loading rows={4} /></Card>}
      {overview.isError && <ErrorState message={errorMessage(overview.error)} onRetry={() => overview.refetch()} />}
      {data && !data.enabled && (
        <Card>
          <EmptyState title="Linked rooms are off" action={configure ? <Button variant="primary" loading={toggle.isPending} onClick={() => toggle.mutate(true)}>Turn on</Button> : undefined}>
            Most hotels do not need this. Turn it on if you sell rooms together, such as a family pair or the whole floor.
          </EmptyState>
        </Card>
      )}
      {data?.enabled && (
        <>
          <Card>
            <CardHeader title="Products" action={configure ? <Button variant="primary" size="sm" onClick={() => setDialog('product')}>Add product</Button> : undefined} />
            {data.products.length === 0 && <EmptyState title="No linked products yet">{configure ? <Button variant="ghost" size="sm" loading={toggle.isPending} onClick={() => toggle.mutate(false)}>Turn linked rooms off</Button> : null}</EmptyState>}
            <ul className="divide-y divide-line/70">
              {data.products.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                  <span>
                    <span className="font-medium">{p.name}</span> {p.kind === 'buyout' && <Badge tone="brass">Whole property</Badge>}
                    <span className="block text-xs text-muted">Rooms {p.rooms.map((r) => r.number).join(', ')}</span>
                  </span>
                  {configure && <Button size="sm" variant="ghost" aria-label={`Retire ${p.name}`} onClick={() => retire.mutate(p.id)}>Retire</Button>}
                </li>
              ))}
            </ul>
          </Card>

          <Card>
            <CardHeader title="Entire Property Only" description="Sell only the whole property on chosen dates. Nobody is cancelled: bookings already made stay, and they keep it closed until they are gone." action={configure && wholes.length > 0 ? <Button size="sm" onClick={() => setDialog('entire')}>Set dates</Button> : undefined} />
            {data.entireOnly.length === 0 && <p className="p-4 text-sm text-muted">{wholes.length ? 'No dates are restricted.' : 'Add a whole-property product to use this.'}</p>}
            <ul className="divide-y divide-line/70">
              {data.entireOnly.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                  <span>
                    <span className="font-medium">{r.productName} only</span>: {dateLabel(r.from)} to {dateLabel(r.to)}
                    <span className="block text-xs text-muted">{r.reason}</span>
                  </span>
                  {configure && <Button size="sm" onClick={() => setDialog({ lift: r })}>Reopen sales</Button>}
                </li>
              ))}
            </ul>
          </Card>

          <Availability />
        </>
      )}
      {dialog === 'product' && <NewProduct onClose={() => setDialog(null)} onDone={done} />}
      {dialog === 'entire' && <EntireOnly products={wholes} onClose={() => setDialog(null)} onDone={done} />}
      {dialog && typeof dialog === 'object' && <Lift restriction={dialog.lift} onClose={() => setDialog(null)} onDone={done} />}
    </div>
  );
}

function Availability() {
  const { base, propertyId, property } = useSession();
  const [from, setFrom] = useState(property.businessDate);
  const [to, setTo] = useState(addDays(property.businessDate, 1));
  const query = useQuery({ queryKey: ['product-availability', propertyId, from, to], queryFn: () => api<ProductAvailability[]>(`${base}/product-availability?from=${from}&to=${to}`), enabled: to > from });
  const linked = query.data?.filter((p) => p.kind !== 'room_type') ?? [];
  return (
    <Card>
      <CardHeader title="What can be sold" description="Open means every room it needs is free for every night." />
      <div className="flex flex-wrap gap-3 border-b border-line p-4">
        <Field label="Arrive">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
        <Field label="Depart" error={to <= from ? 'Must be after arrival' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
      </div>
      {query.isPending && <Loading rows={3} />}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      <ul className="divide-y divide-line/70">
        {linked.map((p) => (
          <li key={p.productId} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
            <span>
              <span className="font-medium">{p.name}</span>
              {p.entireOnly && <span className="block text-xs text-muted">Closed while the whole property is being sold on its own.</span>}
              {p.blockers.length > 0 && <span className="block text-xs text-muted">{p.blockers.map((b) => `Room ${b.roomNumber} is ${REASON[b.reason] ?? b.reason}`).join('. ')}.</span>}
            </span>
            <Badge tone={p.sellable ? 'success' : 'neutral'}>{p.sellable ? 'Open' : 'Closed'}</Badge>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function NewProduct({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId } = useSession();
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'fixed_combination' | 'buyout'>('fixed_combination');
  const [roomIds, setRoomIds] = useState<string[]>([]);
  const mutation = useMutation({ mutationFn: () => api(`${base}/linked-rooms/products`, { body: { code, name, kind, roomIds } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Add a linked product" description="A product cannot be edited once made. Retire it and make another, so existing bookings are never changed under them." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!code.trim() || !name.trim() || !roomIds.length} onClick={() => mutation.mutate()}>Add product</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Not added">{errorMessage(mutation.error)}</Notice>}
        <Field label="Name" required>{(p) => <Input {...p} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Family pair" />}</Field>
        <Field label="Short code" required>{(p) => <Input {...p} value={code} onChange={(e) => setCode(e.target.value)} placeholder="401+402" />}</Field>
        <Field label="Type">{(p) => <Select {...p} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="fixed_combination">Set of rooms</option><option value="buyout">Whole property</option></Select>}</Field>
        <fieldset>
          <legend className="pb-1 text-sm font-medium">Rooms it uses</legend>
          <div className="grid grid-cols-3 gap-2">
            {catalog.data?.rooms.map((r) => (
              <label key={r.id} className="flex min-h-10 items-center gap-2 rounded-[var(--radius-control)] border border-line px-2.5 text-sm">
                <input type="checkbox" checked={roomIds.includes(r.id)} onChange={(e) => setRoomIds((all) => (e.target.checked ? [...all, r.id] : all.filter((id) => id !== r.id)))} />
                {r.number}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Drawer>
  );
}

function EntireOnly({ products, onClose, onDone }: { products: LinkedProductView[]; onClose: () => void; onDone: () => void }) {
  const { base, property } = useSession();
  const [wholeProductId, setWholeProductId] = useState(products[0]?.id ?? '');
  const [from, setFrom] = useState(property.businessDate);
  const [to, setTo] = useState(addDays(property.businessDate, 1));
  const [reason, setReason] = useState('');
  const mutation = useMutation({ mutationFn: () => api(`${base}/linked-rooms/entire-only`, { body: { wholeProductId, from, to, reason } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Entire Property Only" description="Its rooms stop selling singly and in sets on these dates. Channel bookings already made are still accepted, and connected channels are told to stop selling." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={to <= from || !reason.trim()} onClick={() => mutation.mutate()}>Set dates</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Sell only">{(p) => <Select {...p} value={wholeProductId} onChange={(e) => setWholeProductId(e.target.value)}>{products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="Until, not including" error={to <= from ? 'Must be after the start' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
        </div>
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

function Lift({ restriction, onClose, onDone }: { restriction: Overview['entireOnly'][number]; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [reason, setReason] = useState('');
  const mutation = useMutation({ mutationFn: () => api(`${base}/linked-rooms/entire-only/${restriction.id}/remove`, { body: { reason } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Reopen sales" description={`Rooms sell normally again from ${dateLabel(restriction.from)} to ${dateLabel(restriction.to)}.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!reason.trim()} onClick={() => mutation.mutate()}>Reopen sales</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Reason" required>{(p) => <Input {...p} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}
