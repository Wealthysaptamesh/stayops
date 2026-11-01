'use client';

import type { StockBalance } from '@stayops/services';
import { Badge, Button, Card, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateTime, parseQuantity, quantity } from '@/lib/format';
import { useSession } from '@/lib/session';

const KIND_LABEL: Record<string, string> = { opening: 'Opening stock', receipt: 'Received', issue: 'Issued', return: 'Returned', wastage: 'Wasted', adjustment: 'Count adjustment', reversal: 'Reversed' };

interface Movement {
  id: string;
  kind: string;
  quantityMilli: number;
  department: string | null;
  reason: string | null;
  at: string;
  reversesMovementId: string | null;
}

type Dialog = 'add' | { move: StockBalance } | { history: StockBalance } | null;

export default function StockPage() {
  const { base, propertyId, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['stock', propertyId], queryFn: () => api<StockBalance[]>(`${base}/stock`) });
  const [dialog, setDialog] = useState<Dialog>(null);
  const done = () => {
    void client.invalidateQueries();
    setDialog(null);
  };
  const low = query.data?.filter((i) => i.belowReorder) ?? [];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Stock" description="Linen and consumables. Every balance is the sum of its movements, so history always explains it." action={can('stock.manage') ? <Button variant="primary" onClick={() => setDialog('add')}>Add item</Button> : undefined} />
      {low.length > 0 && <Notice tone="warning" title={`${low.length} ${low.length === 1 ? 'item is' : 'items are'} at or below the reorder level`}>{low.map((i) => i.name).join(', ')}</Notice>}
      <Card>
        {query.isPending && <Loading rows={5} />}
        {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
        {query.data && query.data.length === 0 && <EmptyState title="No stock items yet">Add the linen and consumables you want to keep count of.</EmptyState>}
        {query.data && query.data.length > 0 && (
          <Table caption="Stock on hand">
            <thead><tr><Th>Item</Th><Th>Category</Th><Th align="right">On hand</Th><Th align="right">Reorder at</Th><Th /></tr></thead>
            <tbody>
              {query.data.map((i) => (
                <tr key={i.id}>
                  <Td className="font-medium">{i.name}</Td>
                  <Td className="text-muted">{i.category}</Td>
                  <Td align="right" className="tabular"><span className="inline-flex items-center gap-2">{i.belowReorder && <Badge tone="warning">Low</Badge>}{quantity(i.onHandMilli, i.unit)}</span></Td>
                  <Td align="right" className="tabular text-muted">{i.reorderLevelMilli ? quantity(i.reorderLevelMilli, i.unit) : 'Not set'}</Td>
                  <Td align="right">
                    <span className="flex justify-end gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => setDialog({ history: i })}>History</Button>
                      {can('stock.move') && <Button size="sm" onClick={() => setDialog({ move: i })}>Record</Button>}
                    </span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {dialog === 'add' && <AddItem onClose={() => setDialog(null)} onDone={done} />}
      {dialog && typeof dialog === 'object' && 'move' in dialog && <MoveDrawer item={dialog.move} onClose={() => setDialog(null)} onDone={done} />}
      {dialog && typeof dialog === 'object' && 'history' in dialog && <HistoryDrawer item={dialog.history} onClose={() => setDialog(null)} />}
    </div>
  );
}

function AddItem({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { base } = useSession();
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('piece');
  const [category, setCategory] = useState('Linen');
  const [reorder, setReorder] = useState('');
  const reorderMilli = reorder ? parseQuantity(reorder) : 0;
  const mutation = useMutation({ mutationFn: () => api(`${base}/stock/items`, { body: { name, unit, category, reorderLevelMilli: reorderMilli } }), onSuccess: onDone });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Add stock item" width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!name.trim() || !unit.trim() || reorderMilli === null} onClick={() => mutation.mutate()}>Add item</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Item" required>{(p) => <Input {...p} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Bath towel" />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Counted in" required>{(p) => <Input {...p} value={unit} onChange={(e) => setUnit(e.target.value)} />}</Field>
          <Field label="Category">{(p) => <Input {...p} value={category} onChange={(e) => setCategory(e.target.value)} />}</Field>
        </div>
        <Field label="Reorder when at or below" error={reorderMilli === null ? 'Enter a quantity' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={reorder} onChange={(e) => setReorder(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

const MOVES: Array<{ value: string; label: string; outward: boolean; reason: boolean }> = [
  { value: 'issue', label: 'Issue to a department', outward: true, reason: false },
  { value: 'return', label: 'Return from a department', outward: false, reason: false },
  { value: 'wastage', label: 'Wasted or damaged', outward: true, reason: true },
  { value: 'opening', label: 'Opening stock', outward: false, reason: true },
  { value: 'adjustment', label: 'Count adjustment', outward: false, reason: true },
];

function MoveDrawer({ item, onClose, onDone }: { item: StockBalance; onClose: () => void; onDone: () => void }) {
  const { base, can } = useSession();
  const options = MOVES.filter((m) => can('stock.manage') || (m.value !== 'opening' && m.value !== 'adjustment'));
  const [kind, setKind] = useState('issue');
  const [amount, setAmount] = useState('');
  const [direction, setDirection] = useState<'up' | 'down'>('down');
  const [department, setDepartment] = useState('Housekeeping');
  const [reason, setReason] = useState('');
  const move = MOVES.find((m) => m.value === kind) as (typeof MOVES)[number];
  const milli = parseQuantity(amount);
  const negative = kind === 'adjustment' ? direction === 'down' : move.outward;
  const mutation = useMutation({
    mutationFn: () => api(`${base}/stock/items/${item.id}/movements`, { body: { kind, quantityMilli: negative ? -(milli as number) : milli, department: kind === 'issue' || kind === 'return' ? department : undefined, reason: reason.trim() || undefined } }),
    onSuccess: onDone,
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Record: ${item.name}`} description={`${quantity(item.onHandMilli, item.unit)} on hand. Goods from a supplier arrive through Purchases.`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Back</Button><Button variant="primary" loading={mutation.isPending} disabled={!milli || (move.reason && !reason.trim())} onClick={() => mutation.mutate()}>Record</Button></>}>
      <div className="flex flex-col gap-3">
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="What happened">{(p) => <Select {...p} value={kind} onChange={(e) => setKind(e.target.value)}>{options.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select>}</Field>
        {kind === 'adjustment' && <Field label="The count found">{(p) => <Select {...p} value={direction} onChange={(e) => setDirection(e.target.value as 'up' | 'down')}><option value="down">Less than recorded</option><option value="up">More than recorded</option></Select>}</Field>}
        <Field label={`Quantity (${item.unit})`} required error={amount && milli === null ? 'Enter a quantity' : undefined}>{(p) => <Input {...p} inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        {(kind === 'issue' || kind === 'return') && <Field label="Department">{(p) => <Input {...p} value={department} onChange={(e) => setDepartment(e.target.value)} />}</Field>}
        <Field label="Reason" required={move.reason}>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Drawer>
  );
}

function HistoryDrawer({ item, onClose }: { item: StockBalance; onClose: () => void }) {
  const { base, property, can } = useSession();
  const client = useQueryClient();
  const [reversing, setReversing] = useState<Movement | null>(null);
  const [reason, setReason] = useState('');
  const query = useQuery({ queryKey: ['stock-history', item.id], queryFn: () => api<Movement[]>(`${base}/stock/items/${item.id}/history`) });
  const reverse = useMutation({
    mutationFn: () => api(`${base}/stock/movements/${reversing?.id}/reverse`, { body: { reason } }),
    onSuccess: () => {
      setReversing(null);
      setReason('');
      return client.invalidateQueries();
    },
  });
  const reversed = new Set(query.data?.map((m) => m.reversesMovementId));
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`History: ${item.name}`} description={`${quantity(item.onHandMilli, item.unit)} on hand`} footer={<Button variant="ghost" onClick={onClose}>Back</Button>}>
      <div className="flex flex-col gap-3">
        {reverse.isError && <Notice tone="error">{errorMessage(reverse.error)}</Notice>}
        {query.isPending && <Loading rows={4} />}
        {query.data && query.data.length === 0 && <EmptyState title="No movements yet" />}
        <ul className="divide-y divide-line/70">
          {query.data?.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <span>
                <span className="font-medium">{KIND_LABEL[m.kind] ?? m.kind}</span>
                <span className="tabular ml-2">{m.quantityMilli > 0 ? '+' : ''}{quantity(m.quantityMilli, item.unit)}</span>
                <span className="block text-xs text-muted">{dateTime(m.at, property.timezone)}{m.department ? ` · ${m.department}` : ''}{m.reason ? ` · ${m.reason}` : ''}</span>
              </span>
              {can('stock.manage') && m.kind !== 'reversal' && !reversed.has(m.id) && <Button size="sm" variant="ghost" onClick={() => setReversing(m)}>Reverse</Button>}
            </li>
          ))}
        </ul>
        {reversing && (
          <div className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-line bg-canvas p-3">
            <Field label={`Why reverse this ${(KIND_LABEL[reversing.kind] ?? reversing.kind).toLowerCase()} entry?`} required>{(p) => <Input {...p} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setReversing(null)}>Keep it</Button>
              <Button size="sm" variant="danger" loading={reverse.isPending} disabled={!reason.trim()} onClick={() => reverse.mutate()}>Reverse entry</Button>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
