'use client';

import { Badge, Button, Card, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError, errorMessage, fieldError } from '@/lib/api';
import { dateShort, money, parseRupees } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Expense {
  id: string;
  category: string;
  description: string;
  vendorName: string | null;
  netMinor: number;
  taxMinor: number;
  paidVia: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  serviceDate: string;
}

const STATUS = { pending_approval: { label: 'Awaiting approval', tone: 'warning' }, approved: { label: 'Approved', tone: 'success' }, rejected: { label: 'Rejected', tone: 'neutral' } } as const;

export default function ExpensesPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['expenses', propertyId], queryFn: () => api<Expense[]>(`${base}/expenses`) });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`${base}/expenses/${id}/decision`, { body: { approve } }),
    onSuccess: () => client.invalidateQueries(),
    onError: (e) => setError(errorMessage(e)),
  });
  const c = property.currency;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Expenses" description="Simple day-to-day spending. Only approved expenses reach the ledger." action={<Button variant="primary" onClick={() => setCreating(true)}>Add expense</Button>} />
      {error && <Notice tone="error">{error}</Notice>}
      <Card>
        {query.isPending && <Loading rows={5} />}
        {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
        {query.data && query.data.length === 0 && <EmptyState title="No expenses yet" />}
        {query.data && query.data.length > 0 && (
          <Table caption="Expenses">
            <thead><tr><Th>Date</Th><Th>Expense</Th><Th>Paid from</Th><Th>Status</Th><Th align="right">Amount</Th><Th /></tr></thead>
            <tbody>
              {query.data.map((e) => (
                <tr key={e.id}>
                  <Td className="whitespace-nowrap">{dateShort(e.serviceDate)}</Td>
                  <Td><span className="font-medium">{e.description}</span><span className="block text-xs text-muted">{e.category}{e.vendorName ? ` · ${e.vendorName}` : ''}</span></Td>
                  <Td className="capitalize">{e.paidVia === 'payable' ? 'On credit' : e.paidVia}</Td>
                  <Td><Badge tone={STATUS[e.status].tone}>{STATUS[e.status].label}</Badge></Td>
                  <Td align="right" className="font-medium">{money(e.netMinor + e.taxMinor, c)}</Td>
                  <Td align="right">
                    {e.status === 'pending_approval' && can('expense.approve') && (
                      <span className="flex justify-end gap-1.5">
                        <Button size="sm" onClick={() => decide.mutate({ id: e.id, approve: false })}>Reject</Button>
                        <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: e.id, approve: true })}>Approve</Button>
                      </span>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <p className="text-xs text-muted">For small purchases with a receipt. Supplier invoices go in <Link className="underline" href="/finance/bills">Vendor bills</Link>, and goods for stock go through <Link className="underline" href="/operations/purchases">Purchases</Link>.</p>
      {creating && <NewExpense onClose={() => setCreating(false)} onDone={() => { void client.invalidateQueries(); setCreating(false); }} />}
    </div>
  );
}

function NewExpense({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [category, setCategory] = useState('Supplies');
  const [description, setDescription] = useState('');
  const [vendorName, setVendorName] = useState('');
  const [amount, setAmount] = useState('');
  const [paidVia, setPaidVia] = useState('cash');
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/expenses`, { body: { category, description, vendorName: vendorName || undefined, netMinor: minor, paidVia } }),
    onSuccess: onDone,
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Add expense" width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!minor || !description.trim()} onClick={() => mutation.mutate()}>Submit for approval</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" action={mutation.error instanceof ApiError && mutation.error.code === 'shift_required' ? <Link className="text-sm font-medium underline" href="/finance/cash-desk">Open shift</Link> : undefined}>{errorMessage(mutation.error)}</Notice>}
        <Field label="What was it" required error={fieldError(mutation.error, 'description')}>{(p) => <Input {...p} autoFocus value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Category">{(p) => <Select {...p} value={category} onChange={(e) => setCategory(e.target.value)}>{['Supplies', 'Utilities', 'Repairs', 'Laundry service', 'Marketing', 'Other'].map((o) => <option key={o}>{o}</option>)}</Select>}</Field>
          <Field label="Amount (₹)" required error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        </div>
        <Field label="Vendor">{(p) => <Input {...p} value={vendorName} onChange={(e) => setVendorName(e.target.value)} />}</Field>
        <Field label="Paid from">{(p) => <Select {...p} value={paidVia} onChange={(e) => setPaidVia(e.target.value)}><option value="cash">Cash from my shift</option><option value="bank">Bank</option><option value="payable">On credit, pay later</option></Select>}</Field>
      </div>
    </Drawer>
  );
}
