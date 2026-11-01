'use client';

import type { PayableRow } from '@stayops/services';
import { Badge, Button, Card, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Stat, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { api, ApiError, errorMessage, newKey } from '@/lib/api';
import { dateShort, money, parseRupees, rupeesInput } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Aging {
  rows: PayableRow[];
  totals: { notDue: number; d30: number; d60: number; d90: number };
  totalMinor: number;
}

export default function BillsPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['payables', propertyId], queryFn: () => api<Aging>(`${base}/payables`) });
  const [creating, setCreating] = useState(false);
  const [paying, setPaying] = useState<PayableRow | null>(null);
  const c = property.currency;
  const done = () => {
    void client.invalidateQueries();
    setCreating(false);
    setPaying(null);
  };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Vendor bills" description="What the hotel owes its suppliers. A bill against an order clears the goods already received, so nothing is counted twice." action={can('bill.manage') ? <Button variant="primary" onClick={() => setCreating(true)}>Record bill</Button> : undefined} />
      {query.isPending && <Card><Loading rows={5} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Not yet due" value={money(query.data.totals.notDue, c)} />
            <Stat label="1 to 30 days late" value={money(query.data.totals.d30, c)} tone={query.data.totals.d30 ? 'warning' : undefined} />
            <Stat label="31 to 60 days late" value={money(query.data.totals.d60, c)} tone={query.data.totals.d60 ? 'warning' : undefined} />
            <Stat label="Over 60 days late" value={money(query.data.totals.d90, c)} tone={query.data.totals.d90 ? 'danger' : undefined} />
          </div>
          <Card>
            {query.data.rows.length === 0 && <EmptyState title="Nothing outstanding">Paid bills drop off this list.</EmptyState>}
            {query.data.rows.length > 0 && (
              <Table caption="Bills outstanding">
                <thead><tr><Th>Supplier</Th><Th>Invoice</Th><Th>Due</Th><Th align="right">Bill</Th><Th align="right">Outstanding</Th><Th /></tr></thead>
                <tbody>
                  {query.data.rows.map((b) => (
                    <tr key={b.billId}>
                      <Td className="font-medium">{b.supplier}</Td>
                      <Td><span className="tabular">{b.invoiceNumber}</span>{b.duplicate && <Badge tone="warning" className="ml-2">Repeated number</Badge>}</Td>
                      <Td className="whitespace-nowrap">{dateShort(b.dueDate)}{b.daysOverdue > 0 && <span className="block text-xs font-medium text-warning">{b.daysOverdue} days late</span>}</Td>
                      <Td align="right">{money(b.totalMinor, c)}</Td>
                      <Td align="right" className="font-medium">{money(b.outstandingMinor, c)}</Td>
                      <Td align="right">{can('bill.pay') && <Button size="sm" onClick={() => setPaying(b)}>Pay</Button>}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
      {creating && <NewBill onClose={() => setCreating(false)} onDone={done} />}
      {paying && <PayBill bill={paying} onClose={() => setPaying(null)} onDone={done} />}
    </div>
  );
}

interface Order {
  id: string;
  number: string;
  status: string;
  supplierId: string;
  totalMinor: number;
}

function NewBill({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId, property, can } = useSession();
  const suppliers = useQuery({ queryKey: ['suppliers', propertyId], queryFn: () => api<Array<{ id: string; name: string }>>(`${base}/suppliers`), enabled: can('purchase.read') });
  const orders = useQuery({ queryKey: ['purchase-orders', propertyId], queryFn: () => api<Order[]>(`${base}/purchase-orders`), enabled: can('purchase.read') });
  const [supplierId, setSupplierId] = useState('');
  const [orderId, setOrderId] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [billDate, setBillDate] = useState(property.businessDate);
  const [dueDate, setDueDate] = useState(property.businessDate);
  const [category, setCategory] = useState('Services');
  const [net, setNet] = useState('');
  const [tax, setTax] = useState('0');
  const [confirmDuplicate, setConfirmDuplicate] = useState('');
  const key = useRef(newKey());
  const chosen = supplierId || suppliers.data?.[0]?.id || '';
  const netMinor = parseRupees(net);
  const taxMinor = parseRupees(tax);
  const supplierOrders = orders.data?.filter((o) => o.supplierId === chosen && o.status === 'approved') ?? [];
  const mutation = useMutation({
    mutationFn: () => api(`${base}/bills`, { body: { supplierId: chosen, orderId: orderId || undefined, invoiceNumber, billDate, dueDate, category, netMinor, taxMinor, confirmDuplicate: confirmDuplicate.trim() || undefined, idempotencyKey: key.current } }),
    onSuccess: onDone,
    // A refused bill was not recorded, so the corrected attempt is a new request.
    onError: () => {
      key.current = newKey();
    },
  });
  const duplicate = mutation.error instanceof ApiError && mutation.error.code === 'duplicate_invoice';
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Record a bill" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!chosen || !invoiceNumber.trim() || !netMinor || taxMinor === null || (duplicate && !confirmDuplicate.trim())} onClick={() => mutation.mutate()}>Record bill</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && !duplicate && <Notice tone="error" title="Not recorded">{errorMessage(mutation.error)}</Notice>}
        {suppliers.data?.length === 0 && <Notice tone="warning" title="No suppliers yet">Add one in <Link className="underline" href="/operations/purchases">Purchases</Link> first.</Notice>}
        <Field label="Supplier">{(p) => <Select {...p} value={chosen} onChange={(e) => { setSupplierId(e.target.value); setOrderId(''); }}>{suppliers.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>}</Field>
        <Field label="Against a purchase order" hint="Without an order this is a service expense, and no stock moves.">
          {(p) => <Select {...p} value={orderId} onChange={(e) => setOrderId(e.target.value)}><option value="">No order, a service or other expense</option>{supplierOrders.map((o) => <option key={o.id} value={o.id}>{o.number}, {money(o.totalMinor, property.currency)}</option>)}</Select>}
        </Field>
        <Field label="Supplier invoice number" required>{(p) => <Input {...p} value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} />}</Field>
        {duplicate && (
          <Notice tone="warning" title="This looks like a repeat">
            {errorMessage(mutation.error)}. If it is genuinely a different bill, say why and record it again.
            <div className="mt-2 text-ink"><Field label="Why this is not a duplicate" required>{(p) => <Input {...p} value={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.value)} />}</Field></div>
          </Notice>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Bill date">{(p) => <Input {...p} type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} />}</Field>
          <Field label="Due date">{(p) => <Input {...p} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />}</Field>
        </div>
        <Field label="Category">{(p) => <Input {...p} value={category} onChange={(e) => setCategory(e.target.value)} />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount before tax (₹)" required error={net && netMinor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={net} onChange={(e) => setNet(e.target.value)} />}</Field>
          <Field label="Tax on the bill (₹)" error={taxMinor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} />}</Field>
        </div>
      </div>
    </Drawer>
  );
}

function PayBill({ bill, onClose, onDone }: { bill: PayableRow; onClose: () => void; onDone: () => void }) {
  const { base, property } = useSession();
  const [amount, setAmount] = useState(rupeesInput(bill.outstandingMinor));
  const [method, setMethod] = useState<'bank' | 'cash'>('bank');
  const [reference, setReference] = useState('');
  const key = useRef(newKey());
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/bills/${bill.billId}/payments`, { body: { amountMinor: minor, method, reference: reference.trim() || undefined, idempotencyKey: key.current } }),
    onSuccess: onDone,
    onError: (e) => {
      if (e instanceof ApiError && e.status !== 0) key.current = newKey();
    },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Pay ${bill.supplier}`} description={`Invoice ${bill.invoiceNumber}, ${money(bill.outstandingMinor, property.currency)} outstanding. Paying clears the payable and adds no new expense.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!minor} onClick={() => mutation.mutate()}>Record payment</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Not recorded" action={mutation.error instanceof ApiError && mutation.error.code === 'shift_required' ? <Link className="text-sm font-medium underline" href="/finance/cash-desk">Open shift</Link> : undefined}>{errorMessage(mutation.error)}</Notice>}
        <Field label="Amount (₹)" required error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Paid from" hint={method === 'cash' ? 'Comes out of your open cash shift.' : undefined}>{(p) => <Select {...p} value={method} onChange={(e) => setMethod(e.target.value as 'bank' | 'cash')}><option value="bank">Bank</option><option value="cash">Cash from my shift</option></Select>}</Field>
        {method === 'bank' && <Field label="Reference">{(p) => <Input {...p} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field>}
      </div>
    </Drawer>
  );
}
