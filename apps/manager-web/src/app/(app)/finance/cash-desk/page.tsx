'use client';

import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Stat, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateTime, METHOD_LABEL, money, parseRupees } from '@/lib/format';
import { useSession } from '@/lib/session';

interface CashDesk {
  myShift: { id: string; openingFloatMinor: number; openedAt: string; expectedMinor: number; businessDate: string } | null;
  shifts: Array<{ id: string; openedBy: string; status: string; businessDate: string; openingFloatMinor: number; expectedMinor: number | null; countedMinor: number | null; varianceMinor: number | null; reviewNote: string | null; openedAt: string; closedAt: string | null }>;
  recentPayments: Array<{ id: string; method: string; amountMinor: number; reference: string | null; receivedAt: string; code: string | null; guest: string | null }>;
  pendingRefunds: Array<{ id: string; amountMinor: number; reason: string; paymentId: string; code: string | null }>;
}

export default function CashDeskPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries();
  const query = useQuery({ queryKey: ['cash-desk', propertyId], queryFn: () => api<CashDesk>(`${base}/cash-desk`), refetchInterval: 5_000 });
  const [dialog, setDialog] = useState<'open' | 'drop' | 'close' | { review: CashDesk['shifts'][number] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refund = useMutation({
    mutationFn: ({ id, outcome }: { id: string; outcome: 'completed' | 'failed' }) => api(`${base}/refunds/${id}/decision`, { body: { outcome, error: outcome === 'failed' ? 'Marked failed by staff' : undefined } }),
    onSuccess: () => refresh(),
    onError: (e) => setError(errorMessage(e)),
  });
  const c = property.currency;

  if (query.isPending) return <Card><Loading rows={6} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const d = query.data;
  const toReview = d.shifts.filter((s) => s.status === 'closed' && (s.varianceMinor ?? 0) !== 0);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Cash desk" description="Your drawer, the shift ledger, and refunds waiting to complete." />
      {error && <Notice tone="error">{error}</Notice>}
      {d.myShift ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat label="Opening float" value={money(d.myShift.openingFloatMinor, c)} sub={`Opened ${dateTime(d.myShift.openedAt, property.timezone)}`} />
          <Stat label="Expected in drawer" value={money(d.myShift.expectedMinor, c)} sub="Float plus cash collected, less drops and refunds" />
          <div className="flex flex-col justify-center gap-2 rounded-[var(--radius-card)] border border-line bg-surface p-4">
            <Button onClick={() => setDialog('drop')}>Record cash drop</Button>
            <Button variant="primary" onClick={() => setDialog('close')}>Count and close shift</Button>
          </div>
        </div>
      ) : (
        <Card>
          <EmptyState title="You have no open shift" action={<Button variant="primary" onClick={() => setDialog('open')}>Open shift</Button>}>
            Open a shift before collecting cash. UPI, card and transfer do not need one.
          </EmptyState>
        </Card>
      )}

      {d.pendingRefunds.length > 0 && (
        <Card>
          <CardHeader title="Refunds in progress" description="These reserve the guest's credit but do not reduce cash or bank until they complete." />
          <ul className="divide-y divide-line/70">
            {d.pendingRefunds.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <span className="min-w-0"><span className="tabular font-medium">{money(r.amountMinor, c)}</span>{r.code ? ` · ${r.code}` : ''}<span className="block text-xs text-muted">{r.reason}</span></span>
                {can('payment.refund') && (
                  <span className="flex gap-1.5">
                    <Button size="sm" onClick={() => refund.mutate({ id: r.id, outcome: 'failed' })}>It failed</Button>
                    <Button size="sm" variant="primary" onClick={() => refund.mutate({ id: r.id, outcome: 'completed' })}>Refund completed</Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {toReview.length > 0 && can('shift.review') && (
        <Card>
          <CardHeader title="Shift variances to review" />
          <ul className="divide-y divide-line/70">
            {toReview.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <span>Expected <span className="tabular">{money(s.expectedMinor, c)}</span>, counted <span className="tabular">{money(s.countedMinor, c)}</span> · <span className="tabular font-medium text-warning">{money(s.varianceMinor, c)}</span></span>
                <Button size="sm" variant="primary" onClick={() => setDialog({ review: s })}>Review</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title="Recent payments" />
        {d.recentPayments.length === 0 ? (
          <EmptyState title="No payments yet" />
        ) : (
          <Table caption="Recent payments">
            <thead><tr><Th>Received</Th><Th>Guest</Th><Th>Method</Th><Th>Reference</Th><Th align="right">Amount</Th></tr></thead>
            <tbody>
              {d.recentPayments.map((p) => (
                <tr key={p.id}>
                  <Td className="whitespace-nowrap">{dateTime(p.receivedAt, property.timezone)}</Td>
                  <Td>{p.guest ?? <Badge tone="warning">No reservation</Badge>}{p.code && <span className="block text-xs text-muted">{p.code}</span>}</Td>
                  <Td>{METHOD_LABEL[p.method] ?? p.method}</Td>
                  <Td className="text-muted">{p.reference ?? '—'}</Td>
                  <Td align="right" className="font-medium">{money(p.amountMinor, c)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {dialog === 'open' && <AmountDrawer title="Open shift" label="Opening float (₹)" action="Open shift" allowZero onClose={() => setDialog(null)} submit={(amount) => api(`${base}/shifts`, { body: { openingFloatMinor: amount } }).then(refresh)} />}
      {dialog === 'drop' && d.myShift && <AmountDrawer title="Record cash drop" label="Amount moved to safe (₹)" action="Record drop" onClose={() => setDialog(null)} submit={(amount) => api(`${base}/shifts/${d.myShift?.id}/drops`, { body: { amountMinor: amount, note: 'Safe drop' } }).then(refresh)} />}
      {dialog === 'close' && d.myShift && <AmountDrawer title="Count and close shift" description={`Count the drawer. The expected amount is ${money(d.myShift.expectedMinor, c)}.`} label="Counted cash (₹)" action="Close shift" allowZero onClose={() => setDialog(null)} submit={(amount) => api(`${base}/shifts/${d.myShift?.id}/close`, { body: { countedMinor: amount } }).then(refresh)} />}
      {dialog && typeof dialog === 'object' && <ReviewDrawer shift={dialog.review} onClose={() => setDialog(null)} onDone={() => { void refresh(); setDialog(null); }} />}
    </div>
  );
}

function AmountDrawer({ title, description, label, action, allowZero, submit, onClose }: { title: string; description?: string; label: string; action: string; allowZero?: boolean; submit: (amountMinor: number) => Promise<unknown>; onClose: () => void }) {
  const [amount, setAmount] = useState('');
  const minor = parseRupees(amount);
  const valid = minor !== null && (allowZero || minor > 0);
  const mutation = useMutation({ mutationFn: () => submit(minor as number), onSuccess: onClose });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={title} description={description} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!valid} onClick={() => mutation.mutate()}>{action}</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label={label} required error={amount && minor === null ? 'Enter an amount like 5000' : undefined}>{(p) => <Input {...p} autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

function ReviewDrawer({ shift, onClose, onDone }: { shift: CashDesk['shifts'][number]; onClose: () => void; onDone: () => void }) {
  const { base, property } = useSession();
  const [note, setNote] = useState('');
  const mutation = useMutation({ mutationFn: () => api(`${base}/shifts/${shift.id}/review`, { body: { note } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Review shift variance" description={`The drawer was ${money(shift.varianceMinor, property.currency)} against expected. Approving posts this to cash over and short.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!note.trim()} onClick={() => mutation.mutate()}>Approve</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="What happened" required>{(p) => <Input {...p} autoFocus value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}
