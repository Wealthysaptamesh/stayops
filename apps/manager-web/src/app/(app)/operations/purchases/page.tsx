'use client';

import type { PurchasingException, StockBalance } from '@stayops/services';
import { Badge, Button, Card, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { api, errorMessage, newKey } from '@/lib/api';
import { dateShort, money, parseQuantity, parseRupees, quantity } from '@/lib/format';
import { useSession } from '@/lib/session';

interface OrderLine {
  id: string;
  itemName: string;
  unit: string;
  quantityMilli: number;
  unitCostMinor: number;
  receivedMilli: number;
}

export interface Order {
  id: string;
  number: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  totalMinor: number;
  supplierId: string;
  supplier: string;
  createdAt: string;
  lines: OrderLine[];
}

interface Supplier {
  id: string;
  name: string;
}

const STATUS = { pending_approval: { label: 'Awaiting approval', tone: 'warning' }, approved: { label: 'Approved', tone: 'success' }, rejected: { label: 'Rejected', tone: 'neutral' } } as const;

export default function PurchasesPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const orders = useQuery({ queryKey: ['purchase-orders', propertyId], queryFn: () => api<Order[]>(`${base}/purchase-orders`) });
  const exceptions = useQuery({ queryKey: ['purchase-exceptions', propertyId], queryFn: () => api<PurchasingException[]>(`${base}/purchase-exceptions`) });
  const [creating, setCreating] = useState(false);
  const [receiving, setReceiving] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`${base}/purchase-orders/${id}/decision`, { body: { approve } }),
    onSuccess: () => {
      setError(null);
      return client.invalidateQueries();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const c = property.currency;
  const done = () => {
    void client.invalidateQueries();
    setCreating(false);
    setReceiving(null);
  };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Purchases" description="Order, approve, receive. Whoever asks for an order cannot approve it. Bills go in Vendor bills." action={can('purchase.create') ? <Button variant="primary" onClick={() => setCreating(true)}>New order</Button> : undefined} />
      {error && <Notice tone="error">{error}</Notice>}
      {exceptions.data && exceptions.data.length > 0 && (
        <Notice tone="warning" title="Receipts and bills that do not match">
          <ul className="mt-1 flex flex-col gap-0.5">
            {exceptions.data.map((e) => (
              <li key={e.orderId}>{e.orderNumber}: {money(e.billedMinor, c)} billed, {money(e.receivedMinor, c)} received. {e.kind === 'billed_not_received' ? 'Billed for more than arrived.' : 'Received but not billed yet.'}</li>
            ))}
          </ul>
        </Notice>
      )}
      <Card>
        {orders.isPending && <Loading rows={5} />}
        {orders.isError && <ErrorState message={errorMessage(orders.error)} onRetry={() => orders.refetch()} />}
        {orders.data && orders.data.length === 0 && <EmptyState title="No purchase orders yet">For a one-off small purchase, add an expense in Finance instead.</EmptyState>}
        {orders.data && orders.data.length > 0 && (
          <Table caption="Purchase orders">
            <thead><tr><Th>Order</Th><Th>Items</Th><Th>Status</Th><Th align="right">Value</Th><Th /></tr></thead>
            <tbody>
              {orders.data.map((o) => {
                const open = o.lines.some((l) => l.receivedMilli < l.quantityMilli);
                return (
                  <tr key={o.id}>
                    <Td><span className="tabular font-medium">{o.number}</span><span className="block text-xs text-muted">{o.supplier} · {dateShort(o.createdAt)}</span></Td>
                    <Td>
                      {o.lines.map((l) => (
                        <span key={l.id} className="block text-sm">{l.itemName}: <span className="tabular">{quantity(l.receivedMilli)} of {quantity(l.quantityMilli, l.unit)} received</span></span>
                      ))}
                    </Td>
                    <Td><Badge tone={STATUS[o.status].tone}>{STATUS[o.status].label}</Badge></Td>
                    <Td align="right" className="font-medium">{money(o.totalMinor, c)}</Td>
                    <Td align="right">
                      <span className="flex justify-end gap-1.5">
                        {o.status === 'pending_approval' && can('purchase.approve') && (
                          <>
                            <Button size="sm" onClick={() => decide.mutate({ id: o.id, approve: false })}>Reject</Button>
                            <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: o.id, approve: true })}>Approve</Button>
                          </>
                        )}
                        {o.status === 'approved' && open && can('purchase.receive') && <Button size="sm" variant="primary" onClick={() => setReceiving(o)}>Receive</Button>}
                      </span>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <p className="text-xs text-muted">The bill for an order is recorded in <Link className="underline" href="/finance/bills">Vendor bills</Link>, and a difference shows up here.</p>
      {creating && <NewOrder onClose={() => setCreating(false)} onDone={done} />}
      {receiving && <Receive order={receiving} onClose={() => setReceiving(null)} onDone={done} />}
    </div>
  );
}

interface DraftLine {
  key: string;
  itemId: string;
  amount: string;
  cost: string;
}

function NewOrder({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base, propertyId } = useSession();
  const client = useQueryClient();
  const suppliers = useQuery({ queryKey: ['suppliers', propertyId], queryFn: () => api<Supplier[]>(`${base}/suppliers`) });
  const stock = useQuery({ queryKey: ['stock', propertyId], queryFn: () => api<StockBalance[]>(`${base}/stock`) });
  const [supplierId, setSupplierId] = useState('');
  const [newSupplier, setNewSupplier] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([{ key: newKey(), itemId: '', amount: '', cost: '' }]);
  const key = useRef(newKey());
  const items = stock.data ?? [];
  const chosen = supplierId || suppliers.data?.[0]?.id || '';
  const addSupplier = useMutation({
    mutationFn: () => api<{ id: string }>(`${base}/suppliers`, { body: { name: newSupplier } }),
    onSuccess: async (s) => {
      setNewSupplier('');
      await client.invalidateQueries({ queryKey: ['suppliers', propertyId] });
      setSupplierId(s.id);
    },
  });
  const parsed = lines.map((l) => ({ itemId: l.itemId || items[0]?.id || '', quantityMilli: parseQuantity(l.amount), unitCostMinor: parseRupees(l.cost) }));
  const valid = parsed.every((l) => l.itemId && l.quantityMilli && l.unitCostMinor !== null);
  const mutation = useMutation({ mutationFn: () => api(`${base}/purchase-orders`, { body: { supplierId: chosen, lines: parsed, idempotencyKey: key.current } }), onSuccess: onDone });
  const set = (k: string, patch: Partial<DraftLine>) => setLines((all) => all.map((l) => (l.key === k ? { ...l, ...patch } : l)));
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="New purchase order" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!chosen || !valid} onClick={() => mutation.mutate()}>Send for approval</Button></>}>
      <div className="flex flex-col gap-4">
        {(mutation.isError || addSupplier.isError) && <Notice tone="error">{errorMessage(mutation.error ?? addSupplier.error)}</Notice>}
        {suppliers.data && suppliers.data.length > 0 && <Field label="Supplier">{(p) => <Select {...p} value={chosen} onChange={(e) => setSupplierId(e.target.value)}>{suppliers.data.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>}</Field>}
        <div className="flex items-end gap-2">
          <Field label="Add a supplier" className="flex-1">{(p) => <Input {...p} value={newSupplier} onChange={(e) => setNewSupplier(e.target.value)} />}</Field>
          <Button loading={addSupplier.isPending} disabled={!newSupplier.trim()} onClick={() => addSupplier.mutate()}>Add</Button>
        </div>
        {stock.data && items.length === 0 && <Notice tone="warning" title="No stock items yet">Add items in <Link className="underline" href="/operations/stock">Stock</Link> before ordering them.</Notice>}
        <fieldset className="flex flex-col gap-3">
          <legend className="pb-1 text-sm font-semibold">Items</legend>
          {lines.map((l, i) => (
            <div key={l.key} className="grid grid-cols-[1fr_5rem_6rem_auto] items-end gap-2">
              <Field label={`Item ${i + 1}`}>{(p) => <Select {...p} value={l.itemId || items[0]?.id || ''} onChange={(e) => set(l.key, { itemId: e.target.value })}>{items.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>}</Field>
              <Field label="Quantity">{(p) => <Input {...p} inputMode="decimal" value={l.amount} onChange={(e) => set(l.key, { amount: e.target.value })} />}</Field>
              <Field label="Each (₹)">{(p) => <Input {...p} inputMode="decimal" value={l.cost} onChange={(e) => set(l.key, { cost: e.target.value })} />}</Field>
              <Button variant="ghost" aria-label={`Remove item ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((all) => all.filter((x) => x.key !== l.key))}><Trash2 aria-hidden className="size-4" /></Button>
            </div>
          ))}
          <div><Button size="sm" onClick={() => setLines((all) => [...all, { key: newKey(), itemId: '', amount: '', cost: '' }])}><Plus aria-hidden className="size-4" /> Add another item</Button></div>
        </fieldset>
      </div>
    </Drawer>
  );
}

function Receive({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const open = order.lines.filter((l) => l.receivedMilli < l.quantityMilli);
  const [amounts, setAmounts] = useState<Record<string, string>>(Object.fromEntries(open.map((l) => [l.id, String((l.quantityMilli - l.receivedMilli) / 1000)])));
  const key = useRef(newKey());
  const lines = open.map((l) => ({ orderLineId: l.id, quantityMilli: parseQuantity(amounts[l.id] ?? '') ?? -1 })).filter((l) => l.quantityMilli !== 0);
  const mutation = useMutation({ mutationFn: () => api(`${base}/purchase-orders/${order.id}/receipts`, { body: { lines, idempotencyKey: key.current } }), onSuccess: onDone });
  const invalid = !lines.length || lines.some((l) => l.quantityMilli < 0);
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Receive ${order.number}`} description="Enter what actually arrived. Stock rises now, and the cost waits for the bill." width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={invalid} onClick={() => mutation.mutate()}>Record receipt</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error" title="Nothing recorded">{errorMessage(mutation.error)}</Notice>}
        {open.map((l) => (
          <Field key={l.id} label={`${l.itemName} (${l.unit})`} hint={`${quantity(l.quantityMilli - l.receivedMilli, l.unit)} still to come`}>{(p) => <Input {...p} inputMode="decimal" value={amounts[l.id] ?? ''} onChange={(e) => setAmounts((a) => ({ ...a, [l.id]: e.target.value }))} />}</Field>
        ))}
      </div>
    </Drawer>
  );
}
