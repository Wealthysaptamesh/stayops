'use client';

import type { OpenReceivable } from '@stayops/services';
import { Button, Card, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, ApiError, errorMessage, newKey } from '@/lib/api';
import { dateShort, money, parseRupees, PAYER_LABEL, rupeesInput } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Settlement {
  id: string;
  payerType: string;
  payerName: string;
  reference: string;
  receivedMinor: number;
  commissionMinor: number;
  otherDeductionsMinor: number;
  receivedOn: string;
}

export default function SettlementsPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['settlements', propertyId], queryFn: () => api<Settlement[]>(`${base}/settlements`), enabled: can('settlement.manage') });
  const [creating, setCreating] = useState(false);
  const c = property.currency;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Settlements" description="Money from channels and companies arrives net of what they keep. Match it to the bills it pays." action={can('settlement.manage') ? <Button variant="primary" onClick={() => setCreating(true)}>Record settlement</Button> : undefined} />
      <Card>
        {query.isPending && <Loading rows={4} />}
        {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
        {query.data && query.data.length === 0 && <EmptyState title="No settlements yet">Record one when a remittance reaches the bank.</EmptyState>}
        {query.data && query.data.length > 0 && (
          <Table caption="Settlements recorded">
            <thead><tr><Th>From</Th><Th>Reference</Th><Th>Received</Th><Th align="right">In the bank</Th><Th align="right">Commission</Th><Th align="right">Other</Th></tr></thead>
            <tbody>
              {query.data.map((s) => (
                <tr key={s.id}>
                  <Td><span className="font-medium">{s.payerName}</span><span className="block text-xs text-muted">{PAYER_LABEL[s.payerType]}</span></Td>
                  <Td className="tabular">{s.reference}</Td>
                  <Td className="whitespace-nowrap">{dateShort(s.receivedOn)}</Td>
                  <Td align="right" className="font-medium">{money(s.receivedMinor, c)}</Td>
                  <Td align="right">{money(s.commissionMinor, c)}</Td>
                  <Td align="right">{money(s.otherDeductionsMinor, c)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {creating && <NewSettlement onClose={() => setCreating(false)} onDone={() => { void client.invalidateQueries(); setCreating(false); }} />}
    </div>
  );
}

function NewSettlement({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId, property } = useSession();
  const c = property.currency;
  const [payerType, setPayerType] = useState<'ota' | 'company' | 'agent'>('ota');
  const [payerName, setPayerName] = useState('');
  const [reference, setReference] = useState('');
  const [receivedOn, setReceivedOn] = useState(property.businessDate);
  const [received, setReceived] = useState('');
  const [commission, setCommission] = useState('0');
  const [other, setOther] = useState('0');
  const [matches, setMatches] = useState<Record<string, string>>({});
  const key = useRef(newKey());
  const open = useQuery({ queryKey: ['open-receivables', propertyId, payerType], queryFn: () => api<OpenReceivable[]>(`${base}/settlements/open-receivables?payerType=${payerType}`) });
  const receivedMinor = parseRupees(received);
  const commissionMinor = parseRupees(commission);
  const otherMinor = parseRupees(other);
  const picked = Object.entries(matches).map(([folioId, amount]) => ({ folioId, amountMinor: parseRupees(amount) }));
  const matched = picked.reduce((s, m) => s + (m.amountMinor ?? 0), 0);
  const total = (receivedMinor ?? 0) + (commissionMinor ?? 0) + (otherMinor ?? 0);
  const difference = total - matched;
  const ready = receivedMinor !== null && commissionMinor !== null && otherMinor !== null && payerName.trim() && reference.trim() && picked.length > 0 && picked.every((m) => m.amountMinor) && difference === 0;
  const mutation = useMutation({
    mutationFn: () => api(`${base}/settlements`, { body: { payerType, payerName, reference, receivedMinor, commissionMinor, otherDeductionsMinor: otherMinor, receivedOn, matches: picked, idempotencyKey: key.current } }),
    onSuccess: onDone,
    onError: (e) => {
      if (e instanceof ApiError && e.status !== 0) key.current = newKey();
    },
  });
  const toggle = (bill: OpenReceivable, on: boolean) =>
    setMatches((m) => {
      const next = { ...m };
      if (on) next[bill.folioId] = rupeesInput(bill.balanceMinor);
      else delete next[bill.folioId];
      return next;
    });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Record a settlement" footer={<><span className={clsx('mr-auto text-sm font-medium', difference !== 0 && 'text-warning')}>{difference === 0 ? 'Adds up' : `${money(Math.abs(difference), c)} ${difference > 0 ? 'not matched to a bill' : 'more matched than received'}`}</span><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!ready} onClick={() => mutation.mutate()}>Record settlement</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Not recorded">{errorMessage(mutation.error)}</Notice>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Paid by">{(p) => <Select {...p} value={payerType} onChange={(e) => { setPayerType(e.target.value as typeof payerType); setMatches({}); }}><option value="ota">Channel (OTA)</option><option value="company">Company</option><option value="agent">Agent</option></Select>}</Field>
          <Field label="Name" required>{(p) => <Input {...p} value={payerName} onChange={(e) => setPayerName(e.target.value)} />}</Field>
          <Field label="Remittance reference" required>{(p) => <Input {...p} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field>
          <Field label="Reached the bank on">{(p) => <Input {...p} type="date" value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} />}</Field>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="In the bank (₹)" required error={received && receivedMinor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={received} onChange={(e) => setReceived(e.target.value)} />}</Field>
          <Field label="Commission (₹)" error={commissionMinor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={commission} onChange={(e) => setCommission(e.target.value)} />}</Field>
          <Field label="Other deductions (₹)" error={otherMinor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={other} onChange={(e) => setOther(e.target.value)} />}</Field>
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="pb-1 text-sm font-semibold">Bills this pays</legend>
          {open.isPending && <Loading rows={3} />}
          {open.isError && <Notice tone="error">{errorMessage(open.error)}</Notice>}
          {open.data?.length === 0 && <p className="text-sm text-muted">Nothing is owed by this kind of payer right now.</p>}
          {open.data?.map((bill) => {
            const on = bill.folioId in matches;
            return (
              <div key={bill.folioId} className="flex flex-wrap items-center gap-3 rounded-[var(--radius-control)] border border-line p-2.5 text-sm">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input type="checkbox" checked={on} onChange={(e) => toggle(bill, e.target.checked)} />
                  <span className="min-w-0"><span className="font-medium">{bill.guestName}</span><span className="block text-xs text-muted">{bill.reservationCode}{bill.externalRef ? ` · ${bill.externalRef}` : ''} · owes {money(bill.balanceMinor, c)}</span></span>
                </label>
                {on && <div className="w-32"><Field label="Amount (₹)">{(p) => <Input {...p} inputMode="decimal" value={matches[bill.folioId] ?? ''} onChange={(e) => setMatches((m) => ({ ...m, [bill.folioId]: e.target.value }))} />}</Field></div>}
              </div>
            );
          })}
        </fieldset>
      </div>
    </Drawer>
  );
}
