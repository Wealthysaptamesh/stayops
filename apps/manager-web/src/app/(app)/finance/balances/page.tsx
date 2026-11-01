'use client';

import type { BalanceRow } from '@stayops/services';
import { Badge, Card, CardHeader, EmptyState, ErrorState, Loading, PageHeader, Stat, Table, Td, Th } from '@stayops/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { api, errorMessage } from '@/lib/api';
import { money, PAYER_LABEL } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Balances {
  rows: BalanceRow[];
  totalByPayer: Record<string, number>;
  aging: { current: number; d30: number; d60: number; d90: number };
}

export default function BalancesPage() {
  const { base, propertyId, property, can } = useSession();
  const query = useQuery({ queryKey: ['balances', propertyId], queryFn: () => api<Balances>(`${base}/balances`), refetchInterval: 10_000 });
  const c = property.currency;
  if (query.isPending) return <Card><Loading rows={6} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const d = query.data;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Guest balances" description="Who owes the money and why. Every figure comes from posted charges and payments." />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {(['guest', 'company', 'agent', 'ota'] as const).map((p) => <Stat key={p} label={`Owed by ${PAYER_LABEL[p]?.toLowerCase()}`} value={money(d.totalByPayer[p] ?? 0, c)} />)}
      </div>
      <Card>
        <CardHeader title="Age of balances" description="Days since the oldest charge on each bill." />
        <dl className="tabular grid grid-cols-2 gap-3 p-4 text-sm sm:grid-cols-4">
          <div><dt className="text-xs text-muted">0 to 30 days</dt><dd className="font-semibold">{money(d.aging.current, c)}</dd></div>
          <div><dt className="text-xs text-muted">31 to 60 days</dt><dd className="font-semibold">{money(d.aging.d30, c)}</dd></div>
          <div><dt className="text-xs text-muted">61 to 90 days</dt><dd className="font-semibold">{money(d.aging.d60, c)}</dd></div>
          <div><dt className="text-xs text-muted">Over 90 days</dt><dd className="font-semibold">{money(d.aging.d90, c)}</dd></div>
        </dl>
      </Card>
      <Card>
        <CardHeader title="Open balances" />
        {d.rows.length === 0 ? (
          <EmptyState title="No open balances">Every bill is settled.</EmptyState>
        ) : (
          <Table caption="Open balances">
            <thead><tr><Th>Owed by</Th><Th>Type</Th><Th>Guest</Th><Th>Reservation</Th><Th align="right">Age</Th><Th align="right">Balance</Th></tr></thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.folioId}>
                  <Td className="font-medium">{r.payerName}</Td>
                  <Td><Badge>{PAYER_LABEL[r.payerType] ?? r.payerType}</Badge></Td>
                  <Td>{r.guestName}</Td>
                  <Td className="tabular">{can('reservation.read') ? <Link className="text-primary underline" href={`/reservations/${r.reservationId}`}>{r.reservationCode}</Link> : r.reservationCode}</Td>
                  <Td align="right" className="text-muted">{r.ageDays} d</Td>
                  <Td align="right" className={r.balanceMinor > 0 ? 'font-medium' : 'text-muted'}>{money(r.balanceMinor, c)}{r.balanceMinor < 0 && <span className="block text-xs">credit</span>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
