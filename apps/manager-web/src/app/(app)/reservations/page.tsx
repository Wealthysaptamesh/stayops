'use client';

import type { ReservationRow } from '@stayops/services';
import { Badge, Button, Card, EmptyState, ErrorState, Input, Loading, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { useShell } from '@/components/shell';
import { api, errorMessage } from '@/lib/api';
import { dateShort, money, SOURCE_LABEL, STATUS_LABEL, STATUS_TONE } from '@/lib/format';
import { useSession } from '@/lib/session';

const PAGE = 50;

function ReservationList() {
  const { base, property, propertyId, can } = useSession();
  const { openNewBooking } = useShell();
  const params = useSearchParams();
  const router = useRouter();
  const [search, setSearch] = useState(params.get('search') ?? '');
  const [status, setStatus] = useState(params.get('status') ?? '');
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    setSearch(params.get('search') ?? '');
    setOffset(0);
  }, [params]);

  const query = useQuery({
    queryKey: ['reservations', propertyId, params.get('search') ?? '', status, offset],
    queryFn: () => api<{ rows: ReservationRow[]; hasMore: boolean }>(`${base}/reservations?search=${encodeURIComponent(params.get('search') ?? '')}&status=${status}&limit=${PAGE}&offset=${offset}`),
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Reservations" description="Every stay, by booking date, newest first." action={can('group.read') ? <Link href="/reservations/groups" className="inline-flex h-10 items-center rounded-[var(--radius-control)] border border-line-strong bg-surface px-4 text-sm font-medium hover:bg-subtle">Group blocks</Link> : undefined} />
      <form
        className="mb-3 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          router.push(`/reservations?search=${encodeURIComponent(search.trim())}`);
        }}
      >
        <label className="min-w-52 flex-1 sm:max-w-sm">
          <span className="sr-only">Search by guest, code, phone or channel reference</span>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Guest, code, phone or channel reference" />
        </label>
        <Button type="submit">Search</Button>
        <label>
          <span className="sr-only">Status</span>
          <Select
            value={status}
            className="w-44"
            onChange={(e) => {
              setStatus(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">All statuses</option>
            {Object.entries(STATUS_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </label>
      </form>
      <Card>
        {query.isPending && <Loading label="Loading reservations" rows={8} />}
        {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
        {query.data && query.data.rows.length === 0 && (
          <EmptyState title={params.get('search') ? 'No reservations match that search' : 'No reservations yet'} action={can('reservation.create') ? <Button variant="primary" onClick={() => openNewBooking()}>New booking</Button> : undefined}>
            {params.get('search') ? 'Try a guest name, a booking code like SO-ABC123, or a phone number.' : undefined}
          </EmptyState>
        )}
        {query.data && query.data.rows.length > 0 && (
          <>
            {/* Cards on a phone, a dense table where there is room. */}
            <ul className="md:hidden">
              {query.data.rows.map((r) => (
                <li key={r.id} className="border-b border-line/70 last:border-b-0">
                  <Link href={`/reservations/${r.id}`} className="flex flex-col gap-1 px-4 py-3">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-semibold">{r.guestName}</span>
                      <Badge tone={STATUS_TONE[r.status as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[r.status] ?? r.status}</Badge>
                    </span>
                    <span className="text-xs text-muted">
                      {r.checkIn && r.checkOut ? `${dateShort(r.checkIn)} to ${dateShort(r.checkOut)} · ${r.rooms.length ? `Room ${r.rooms.join(', ')}` : 'No room'} · ${SOURCE_LABEL[r.source]}` : 'Opening balance'}
                    </span>
                    {r.balanceMinor > 0 && <span className="tabular text-xs font-medium text-warning">{money(r.balanceMinor, property.currency)} due</span>}
                  </Link>
                </li>
              ))}
            </ul>
            <div className="hidden md:block">
              <Table caption="Reservations">
                <thead>
                  <tr>
                    <Th>Guest</Th>
                    <Th>Code</Th>
                    <Th>Stay</Th>
                    <Th>Room</Th>
                    <Th>Source</Th>
                    <Th>Status</Th>
                    <Th align="right">Booked value</Th>
                    <Th align="right">Balance</Th>
                  </tr>
                </thead>
                <tbody>
                  {query.data.rows.map((r) => (
                    <tr key={r.id} className="hover:bg-canvas">
                      <Td>
                        <Link href={`/reservations/${r.id}`} className="font-medium hover:underline">
                          {r.guestName}
                        </Link>
                      </Td>
                      <Td className="tabular text-muted">{r.code}</Td>
                      <Td className="whitespace-nowrap">
                        {r.checkIn && r.checkOut ? `${dateShort(r.checkIn)} to ${dateShort(r.checkOut)}` : 'Opening balance'}
                      </Td>
                      <Td className="tabular">{r.rooms.join(', ') || '—'}</Td>
                      <Td>{SOURCE_LABEL[r.source] ?? r.source}</Td>
                      <Td>
                        <span className="flex flex-wrap gap-1">
                          <Badge tone={STATUS_TONE[r.status as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[r.status] ?? r.status}</Badge>
                          {r.allocationStatus !== 'allocated' && r.status === 'confirmed' && <Badge tone="danger">No room secured</Badge>}
                        </span>
                      </Td>
                      <Td align="right">{money(r.bookedTotalMinor, property.currency)}</Td>
                      <Td align="right" className={r.balanceMinor > 0 ? 'font-medium text-warning' : 'text-muted'}>
                        {r.balanceMinor === 0 ? '—' : money(r.balanceMinor, property.currency)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
              <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                Newer
              </Button>
              <span className="tabular text-xs text-muted">
                Showing {offset + 1} to {offset + query.data.rows.length}
              </span>
              <Button size="sm" disabled={!query.data.hasMore} onClick={() => setOffset(offset + PAGE)}>
                Older
              </Button>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}

export default function ReservationsPage() {
  return (
    <Suspense fallback={<Card><Loading rows={8} /></Card>}>
      <ReservationList />
    </Suspense>
  );
}
