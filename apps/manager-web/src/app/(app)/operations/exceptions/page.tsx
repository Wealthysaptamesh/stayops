'use client';

import type { ExceptionView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import { useSession } from '@/lib/session';

const KIND: Record<string, { title: string; help: string; actions: Array<{ value: string; label: string }> }> = {
  oversale: {
    title: 'Booking with no room available',
    help: 'The channel accepted this before it knew the hotel was full. The booking is kept. Secure a room if one frees up, or cancel after agreeing it with the guest and the channel.',
    actions: [
      { value: 'allocate', label: 'Assign a room now' },
      { value: 'cancel_reservation', label: 'Cancel, guest moved elsewhere' },
    ],
  },
  fragmentation: {
    title: 'No single room for the whole stay',
    help: 'Each night has a room, but no one room is free throughout. Sales on these dates are stopped until this is resolved. Move a booking, or agree a room change with the guest.',
    actions: [
      { value: 'allocate', label: 'Assign a room now' },
      { value: 'cancel_reservation', label: 'Cancel, guest moved elsewhere' },
    ],
  },
  amendment_conflict: {
    title: 'Channel change could not be applied',
    help: 'The channel changed the stay and the new nights are not available. The old nights stay protected, but they do not satisfy the new request.',
    actions: [
      { value: 'allocate', label: 'Apply the requested dates' },
      { value: 'keep_protected', label: 'Keep original dates, agreed with channel' },
      { value: 'cancel_reservation', label: 'Cancel, agreed with channel' },
    ],
  },
  paid_unallocated: {
    title: 'Payment received with no room',
    help: 'The guest paid after their hold expired and the room had gone. A refund has been requested, and they have not been told they are booked. Complete the refund in the cash desk.',
    actions: [{ value: 'note', label: 'Record what was done' }],
  },
  intake_failed: {
    title: 'Channel message could not be applied',
    help: 'The channel sent something StayOps could not act on, shown below. Nothing was changed. Fix the cause, such as a missing room mapping, then try it again. Check the channel directly if this could be a live booking.',
    actions: [
      { value: 'retry_event', label: 'Try this message again' },
      { value: 'note', label: 'Handled outside StayOps' },
    ],
  },
};

export default function ExceptionsPage() {
  const { base, propertyId, can, property } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['exceptions', propertyId], queryFn: () => api<ExceptionView[]>(`${base}/exceptions`), refetchInterval: 5_000 });
  const [resolving, setResolving] = useState<ExceptionView | null>(null);
  const open = query.data?.filter((e) => e.status === 'open') ?? [];
  const resolved = query.data?.filter((e) => e.status === 'resolved') ?? [];

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <PageHeader title="Allocation exceptions" description="Cases where a confirmed commitment and the physical rooms disagree. Nothing here is hidden or auto-deleted." />
      {query.isPending && <Card><Loading rows={4} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && open.length === 0 && <Card><EmptyState title="No open exceptions">Every confirmed booking has a room.</EmptyState></Card>}
      {open.map((e) => {
        const info = KIND[e.kind];
        const detail = e.detail as { amountMinor?: number; guest?: string; error?: string; reason?: string; externalRef?: string; requested?: { checkIn: string; checkOut: string }; protected?: { checkIn: string; checkOut: string } };
        return (
          <Card key={e.id}>
            <CardHeader title={info?.title ?? e.kind} description={dateTime(e.createdAt, property.timezone)} action={<Badge tone="danger">Open</Badge>} />
            <div className="flex flex-col gap-3 p-4 text-sm">
              <p className="text-muted">{info?.help}</p>
              <dl className="grid grid-cols-2 gap-3">
                {(e.guestName ?? detail.guest) && <div><dt className="text-xs text-muted">Guest</dt><dd className="font-medium">{e.guestName ?? detail.guest}</dd></div>}
                {e.reservationCode && <div><dt className="text-xs text-muted">Reservation</dt><dd><Link className="font-medium text-primary underline" href={`/reservations/${e.reservationId}`}>{e.reservationCode}</Link></dd></div>}
                {detail.amountMinor !== undefined && <div><dt className="text-xs text-muted">Paid</dt><dd className="tabular font-medium">{money(detail.amountMinor, property.currency)}</dd></div>}
                {detail.requested && <div><dt className="text-xs text-muted">Requested</dt><dd>{detail.requested.checkIn} to {detail.requested.checkOut}</dd></div>}
                {detail.protected && <div><dt className="text-xs text-muted">Protected</dt><dd>{detail.protected.checkIn} to {detail.protected.checkOut}</dd></div>}
                {detail.externalRef && <div><dt className="text-xs text-muted">Channel reference</dt><dd className="font-medium">{detail.externalRef}</dd></div>}
                {(detail.error ?? detail.reason) && <div className="col-span-2"><dt className="text-xs text-muted">Why</dt><dd>{detail.error ?? detail.reason}</dd></div>}
              </dl>
              {can('exception.resolve') && <div><Button variant="primary" onClick={() => setResolving(e)}>Resolve</Button></div>}
            </div>
          </Card>
        );
      })}
      {resolved.length > 0 && (
        <Card>
          <CardHeader title="Resolved" />
          <ul className="divide-y divide-line/70">
            {resolved.slice(0, 20).map((e) => (
              <li key={e.id} className="px-4 py-2.5 text-sm">
                <span className="font-medium">{KIND[e.kind]?.title ?? e.kind}</span>
                <span className="block text-xs text-muted">{e.resolution}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {resolving && <ResolveDrawer exception={resolving} onClose={() => setResolving(null)} onDone={() => { void client.invalidateQueries(); setResolving(null); }} />}
    </div>
  );
}

function ResolveDrawer({ exception, onClose, onDone }: { exception: ExceptionView; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const actions = KIND[exception.kind]?.actions ?? [{ value: 'note', label: 'Record what was done' }];
  const [action, setAction] = useState(actions[0]?.value ?? 'note');
  const [note, setNote] = useState('');
  const mutation = useMutation({ mutationFn: () => api(`${base}/exceptions/${exception.id}/resolve`, { body: { action, note } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Resolve this case" width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!note.trim()} onClick={() => mutation.mutate()}>Resolve</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Not resolved. The case stays open.">{errorMessage(mutation.error)}</Notice>}
        <Field label="What happens">{(p) => <Select {...p} value={action} onChange={(e) => setAction(e.target.value)}>{actions.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}</Select>}</Field>
        <Field label="Note for the record" required>{(p) => <Input {...p} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}
