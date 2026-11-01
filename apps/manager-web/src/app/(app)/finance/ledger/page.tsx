'use client';

import type { TrialBalance } from '@stayops/services';
import { Badge, Card, CardHeader, ErrorState, Loading, Notice, PageHeader, Table, Td, Th } from '@stayops/ui';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/lib/session';

export default function LedgerPage() {
  const { base, propertyId, property } = useSession();
  const query = useQuery({ queryKey: ['trial-balance', propertyId], queryFn: () => api<TrialBalance>(`${base}/ledger/trial-balance`) });
  const c = property.currency;
  if (query.isPending) return <Card><Loading rows={10} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const d = query.data;
  const balanced = d.totalDebitMinor === d.totalCreditMinor;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Ledger" description="An operational double-entry subledger. Posted entries never change; corrections are reversals." />
      <Notice tone="warning" title="Not statutory accounts">
        Tax rates in this demonstration are synthetic. Exact rules need an accountant's approval before any real use, and this does not file returns.
      </Notice>
      <Card>
        <CardHeader title="Trial balance" action={<Badge tone={balanced ? 'success' : 'danger'}>{balanced ? 'Balanced' : 'Out of balance'}</Badge>} />
        <Table caption="Trial balance">
          <thead><tr><Th>Code</Th><Th>Account</Th><Th>Type</Th><Th align="right">Debit</Th><Th align="right">Credit</Th><Th align="right">Net</Th></tr></thead>
          <tbody>
            {d.accounts.filter((a) => a.debitMinor || a.creditMinor).map((a) => (
              <tr key={a.code}>
                <Td className="tabular text-muted">{a.code}</Td>
                <Td className="font-medium">{a.name}</Td>
                <Td className="capitalize text-muted">{a.type}</Td>
                <Td align="right">{money(a.debitMinor, c)}</Td>
                <Td align="right">{money(a.creditMinor, c)}</Td>
                <Td align="right" className="font-medium">{money(a.netMinor, c)}</Td>
              </tr>
            ))}
            <tr>
              <Td colSpan={3} className="font-semibold">Total</Td>
              <Td align="right" className="font-semibold">{money(d.totalDebitMinor, c)}</Td>
              <Td align="right" className="font-semibold">{money(d.totalCreditMinor, c)}</Td>
              <Td />
            </tr>
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
