'use client';

import type { GroupView, PropertyCatalog } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { api, ApiError, errorMessage, fieldError, newKey } from '@/lib/api';
import { dateLabel, dateShort, money, parseRupees, STATUS_LABEL } from '@/lib/format';
import { useSession } from '@/lib/session';

export default function GroupsPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['groups', propertyId], queryFn: () => api<GroupView[]>(`${base}/groups`) });
  const [creating, setCreating] = useState(false);
  const [pickup, setPickup] = useState<GroupView | null>(null);
  const [release, setRelease] = useState<GroupView | null>(null);
  const done = () => {
    void client.invalidateQueries();
    setCreating(false);
    setPickup(null);
    setRelease(null);
  };
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Group blocks" description="Rooms held for a group at an agreed rate. They count against availability from the moment they are blocked." action={can('group.manage') ? <Button variant="primary" onClick={() => setCreating(true)}>Block rooms</Button> : undefined} />
      {query.isPending && <Card><Loading rows={4} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && query.data.length === 0 && <Card><EmptyState title="No group blocks">Block rooms for a wedding, tour or conference, then add guests as the rooming list comes in.</EmptyState></Card>}
      {query.data?.map((g) => (
        <Card key={g.id}>
          <CardHeader
            title={g.name}
            description={`${g.contactName} · ${g.roomTypeName} · ${dateLabel(g.from)} to ${dateLabel(g.to)} · ${money(g.negotiatedNetMinor, property.currency)} a night before tax`}
            action={g.status === 'open' ? <Badge tone="info">Open</Badge> : <Badge>Released</Badge>}
          />
          <dl className="grid grid-cols-3 gap-3 border-b border-line p-4 text-sm">
            <div><dt className="text-xs text-muted">Blocked</dt><dd className="tabular font-semibold">{g.blocked}</dd></div>
            <div><dt className="text-xs text-muted">Picked up</dt><dd className="tabular font-semibold">{g.pickedUp}</dd></div>
            <div><dt className="text-xs text-muted">Still held</dt><dd className="tabular font-semibold">{g.unpicked}</dd></div>
          </dl>
          {g.roomingList.length > 0 && (
            <ul className="divide-y divide-line/70 border-b border-line">
              {g.roomingList.map((r) => (
                <li key={r.reservationId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                  <span><Link className="font-medium text-primary underline" href={`/reservations/${r.reservationId}`}>{r.guestName}</Link><span className="ml-2 text-xs text-muted">{r.code}</span></span>
                  <span className="text-xs text-muted">{r.rooms.length ? `Room ${r.rooms.join(', ')}` : 'No room'} · {STATUS_LABEL[r.status]}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-xs text-muted">{g.status === 'open' ? `Unpicked rooms go back on sale after ${dateShort(g.releaseOn)}.` : 'Unpicked rooms are back on sale. Guests already picked up keep their rooms.'}</p>
            {g.status === 'open' && (
              <span className="flex flex-wrap gap-2">
                {can('group.manage') && g.unpicked > 0 && <Button onClick={() => setRelease(g)}>Release unpicked</Button>}
                {can('group.pickup') && g.unpicked > 0 && <Button variant="primary" onClick={() => setPickup(g)}>Add a guest</Button>}
              </span>
            )}
          </div>
        </Card>
      ))}
      {creating && <NewBlock onClose={() => setCreating(false)} onDone={done} />}
      {pickup && <Pickup group={pickup} onClose={() => setPickup(null)} onDone={done} />}
      {release && <Release group={release} onClose={() => setRelease(null)} onDone={done} />}
    </div>
  );
}

function NewBlock({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId, property } = useSession();
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });
  const [name, setName] = useState('');
  const [contactName, setContactName] = useState('');
  const [roomTypeId, setRoomTypeId] = useState('');
  const [from, setFrom] = useState(property.businessDate);
  const [to, setTo] = useState('');
  const [quantity, setQuantity] = useState('2');
  const [rate, setRate] = useState('');
  const [releaseOn, setReleaseOn] = useState(property.businessDate);
  const type = roomTypeId || catalog.data?.roomTypes[0]?.id || '';
  const minor = parseRupees(rate);
  const count = Number(quantity);
  const datesOk = to > from && releaseOn <= from;
  const mutation = useMutation({ mutationFn: () => api(`${base}/groups`, { body: { name, contactName, roomTypeId: type, from, to, quantity: count, negotiatedNetMinor: minor, releaseOn } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Block rooms for a group" description="All the rooms are claimed together. If they are not all free, nothing is blocked." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!name.trim() || !contactName.trim() || !type || !minor || !datesOk || !Number.isInteger(count) || count < 1} onClick={() => mutation.mutate()}>Block rooms</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Nothing was blocked">{errorMessage(mutation.error)}</Notice>}
        <Field label="Group name" required error={fieldError(mutation.error, 'name')}>{(p) => <Input {...p} autoFocus value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Contact" required>{(p) => <Input {...p} value={contactName} onChange={(e) => setContactName(e.target.value)} />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Room type">{(p) => <Select {...p} value={type} onChange={(e) => setRoomTypeId(e.target.value)}>{catalog.data?.roomTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>}</Field>
          <Field label="Rooms" required>{(p) => <Input {...p} type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />}</Field>
          <Field label="Arrive">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="Depart" required error={to && to <= from ? 'Must be after arrival' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
        </div>
        <Field label="Agreed rate a night, before tax (₹)" required hint="Applies to this group only. Public rates do not change." error={rate && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />}</Field>
        <Field label="Release unpicked rooms after" error={releaseOn > from ? 'Must be on or before arrival' : undefined}>{(p) => <Input {...p} type="date" value={releaseOn} onChange={(e) => setReleaseOn(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

function Pickup({ group, onClose, onDone }: { group: GroupView; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [adults, setAdults] = useState('2');
  const [children, setChildren] = useState('0');
  const key = useRef(newKey());
  const mutation = useMutation({
    mutationFn: () => api(`${base}/groups/${group.id}/pickup`, { body: { guest: { fullName, phone: phone.trim() || undefined }, adults: Number(adults), children: Number(children), idempotencyKey: key.current } }),
    onSuccess: onDone,
    onError: (e) => {
      if (e instanceof ApiError && e.status !== 0) key.current = newKey();
    },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Add a guest to ${group.name}`} description={`${group.unpicked} of ${group.blocked} rooms still held. This uses one of them.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!fullName.trim()} onClick={() => mutation.mutate()}>Add guest</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Guest not added">{errorMessage(mutation.error)}</Notice>}
        <Field label="Guest name" required>{(p) => <Input {...p} autoFocus value={fullName} onChange={(e) => setFullName(e.target.value)} />}</Field>
        <Field label="Phone">{(p) => <Input {...p} value={phone} onChange={(e) => setPhone(e.target.value)} />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Adults">{(p) => <Input {...p} type="number" min={1} value={adults} onChange={(e) => setAdults(e.target.value)} />}</Field>
          <Field label="Children">{(p) => <Input {...p} type="number" min={0} value={children} onChange={(e) => setChildren(e.target.value)} />}</Field>
        </div>
      </div>
    </Drawer>
  );
}

function Release({ group, onClose, onDone }: { group: GroupView; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [reason, setReason] = useState('');
  const mutation = useMutation({ mutationFn: () => api(`${base}/groups/${group.id}/release`, { body: { reason } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Release unpicked rooms" description={`${group.unpicked} rooms go back on sale. The ${group.pickedUp} guests already added keep theirs.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="danger" loading={mutation.isPending} disabled={!reason.trim()} onClick={() => mutation.mutate()}>Release rooms</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Reason" required>{(p) => <Input {...p} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}
