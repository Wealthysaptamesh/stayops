'use client';

import { MAX_PAYMENT_MINOR } from '@stayops/contracts';
import { addDays } from '@stayops/domain';
import type { CheckoutPreview, FolioView, PropertyCatalog, ReservationDetail } from '@stayops/services';
import { Badge, Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th, clsx } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use, useEffect, useRef, useState, Suspense, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, ApiError, errorMessage, newKey } from '@/lib/api';
import { CONDITION_LABEL, CONDITION_TONE, dateLabel, dateShort, dateTime, METHOD_LABEL, money, parseRupees, PAYER_LABEL, rupeesInput, SOURCE_LABEL, STATUS_LABEL, STATUS_TONE } from '@/lib/format';
import { useSession } from '@/lib/session';

type Charge = FolioView['charges'][number];
type Invoice = FolioView['invoices'][number];
type Night = ReservationDetail['items'][number]['schedule'][number];

type Panel = 'checkin' | 'checkout' | 'payment' | 'charge' | 'move' | 'cancel' | { refund: FolioView['payments'][number] } | { correct: Charge } | { credit: Invoice } | { rate: { itemId: string; night: Night } } | null;

function useDetail(id: string) {
  const { base } = useSession();
  return useQuery({ queryKey: ['reservation', id], queryFn: () => api<ReservationDetail>(`${base}/reservations/${id}`), refetchInterval: 5_000 });
}

function useFolio(id: string | undefined) {
  const { base, can } = useSession();
  return useQuery({ queryKey: ['folio', id], queryFn: () => api<FolioView>(`${base}/folios/${id}`), enabled: Boolean(id) && can('folio.read'), refetchInterval: 5_000 });
}

function Detail({ id }: { id: string }) {
  const { base, can, property } = useSession();
  const params = useSearchParams();
  const query = useDetail(id);
  const folio = useFolio(query.data?.folioIds[0]);
  const [panel, setPanel] = useState<Panel>(null);
  // Checkout knows what is due today, which can be less than the whole stay when the guest leaves early.
  const [checkoutDueMinor, setCheckoutDueMinor] = useState<number | null>(null);
  const autoOpened = useRef(false);

  useEffect(() => {
    if (!autoOpened.current && query.data?.status === 'checked_in' && params.get('action') === 'checkout') {
      autoOpened.current = true;
      setPanel('checkout');
    }
  }, [params, query.data?.status]);

  const audit = useQuery({
    queryKey: ['audit', id],
    queryFn: () => api<Array<{ id: string; action: string; actor: string; at: string; reason: string | null }>>(`${base}/audit?entityType=reservation&entityId=${id}`),
    enabled: can('report.read'),
  });

  if (query.isPending) return <Card><Loading label="Loading reservation" rows={8} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const r = query.data;
  const item = r.items[0];
  const currency = r.currency;
  const f = folio.data;
  const canMove = can('reservation.move') && ['confirmed', 'held', 'checked_in'].includes(r.status);
  // The bill counts posted charges only. Nights still to post are owed as well, so they decide whether this is paid up.
  const scheduledMinor = r.items.flatMap((i) => i.schedule).filter((s) => s.status === 'scheduled').reduce((sum, s) => sum + s.grossMinor, 0);
  const stillToPayMinor = (f?.balanceMinor ?? 0) + scheduledMinor;
  const stayEnded = r.status === 'cancelled' || r.status === 'no_show';

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader
        title={r.guest.fullName}
        description={<>Reservation {r.code}{r.externalRef ? ` · Channel reference ${r.externalRef}` : ''}</>}
        action={
          <>
            {r.status === 'confirmed' && can('reservation.check_in') && <Button variant="primary" disabled={r.allocationStatus !== 'allocated'} onClick={() => setPanel('checkin')}>Check in</Button>}
            {r.status === 'checked_in' && can('reservation.check_out') && <Button variant="primary" onClick={() => setPanel('checkout')}>Check out</Button>}
            {f?.status === 'open' && can('payment.collect') && <Button onClick={() => { setCheckoutDueMinor(null); setPanel('payment'); }}>Collect payment</Button>}
            {canMove && <Button onClick={() => setPanel('move')}>Change stay</Button>}
            {['confirmed', 'held'].includes(r.status) && can('reservation.cancel') && <Button variant="danger" onClick={() => setPanel('cancel')}>Cancel</Button>}
          </>
        }
      >
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge tone={STATUS_TONE[r.status as keyof typeof STATUS_TONE] ?? 'neutral'}>{STATUS_LABEL[r.status]}</Badge>
          <Badge>{SOURCE_LABEL[r.source]}</Badge>
          <Badge>Paid by {PAYER_LABEL[r.payerType]}{r.companyName ? `: ${r.companyName}` : ''}</Badge>
          {f && (f.balanceMinor > 0 ? <Badge tone="warning">{money(f.balanceMinor, currency)} due</Badge> : stayEnded && f.balanceMinor < 0 ? <Badge tone="warning">{money(-f.balanceMinor, currency)} credit to settle</Badge> : f.chargesMinor === 0 && f.paymentsMinor === 0 ? <Badge>Nothing charged yet</Badge> : stillToPayMinor > 0 ? <Badge tone="warning">{money(stillToPayMinor, currency)} still to pay</Badge> : <Badge tone="success">Paid up</Badge>)}
        </div>
      </PageHeader>

      {r.allocationStatus === 'unallocated' && (
        <Notice tone="error" title="No room is secured for this confirmed booking" action={<Link className="text-sm font-medium underline" href="/operations/exceptions">Resolve</Link>}>
          The channel accepted this booking when no room was available. It is kept on record until someone decides what to do.
        </Notice>
      )}
      {r.allocationStatus === 'amendment_allocation_conflict' && item && (
        <Notice tone="error" title="The channel changed this booking and it could not be applied" action={<Link className="text-sm font-medium underline" href="/operations/exceptions">Resolve</Link>}>
          Requested {item.requestedCheckIn && dateShort(item.requestedCheckIn)} to {item.requestedCheckOut && dateShort(item.requestedCheckOut)}. The original nights {dateShort(item.checkIn)} to {dateShort(item.checkOut)} stay protected until this is resolved, and they do not satisfy the new request.
        </Notice>
      )}

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="md:col-span-2">
          <CardHeader title="Stay" />
          {r.items.length === 0 && <p className="p-4 text-sm text-muted">This is a balance brought over from the previous system, so there is no stay to show. Collect it here as usual.</p>}
          {r.items.map((i) => (
            <dl key={i.id} className="grid grid-cols-2 gap-x-4 gap-y-3 p-4 text-sm sm:grid-cols-3">
              <div><dt className="text-xs text-muted">Check-in</dt><dd className="font-medium">{dateLabel(i.checkIn)}</dd></div>
              <div><dt className="text-xs text-muted">Check-out</dt><dd className="font-medium">{dateLabel(i.checkOut)}</dd></div>
              <div><dt className="text-xs text-muted">Guests</dt><dd className="font-medium">{i.adults} adult{i.adults === 1 ? '' : 's'}{i.children ? `, ${i.children} child${i.children === 1 ? '' : 'ren'}` : ''}</dd></div>
              <div><dt className="text-xs text-muted">Booked as</dt><dd className="font-medium">{i.productName}</dd></div>
              <div className="col-span-2">
                <dt className="text-xs text-muted">Room</dt>
                <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
                  {i.rooms.length === 0 && <span className="font-medium text-danger">None secured</span>}
                  {i.rooms.map((room) => (
                    <span key={room.id} className="flex items-center gap-1.5">
                      <span className="tabular font-medium">{room.number}</span>
                      <Badge tone={CONDITION_TONE[room.condition as keyof typeof CONDITION_TONE] ?? 'neutral'}>{CONDITION_LABEL[room.condition]}</Badge>
                    </span>
                  ))}
                  {i.assignmentFixed && i.status !== 'checked_in' && <Badge tone="brass">Promised to guest</Badge>}
                </dd>
              </div>
            </dl>
          ))}
        </Card>
        <Card>
          <CardHeader title="Guest" />
          <dl className="flex flex-col gap-2 p-4 text-sm">
            <div><dt className="text-xs text-muted">Name</dt><dd className="font-medium">{r.guest.fullName}</dd></div>
            <div><dt className="text-xs text-muted">Phone</dt><dd>{r.guest.phone ?? 'Not recorded'}</dd></div>
            <div><dt className="text-xs text-muted">Email</dt><dd className="break-all">{r.guest.email ?? 'Not recorded'}</dd></div>
            {r.leadSource && <div><dt className="text-xs text-muted">How they found us</dt><dd>{r.leadSource}</dd></div>}
            {r.notes && <div><dt className="text-xs text-muted">Notes</dt><dd>{r.notes}</dd></div>}
          </dl>
        </Card>
      </div>

      {can('folio.read') && (
        <Card>
          <CardHeader
            title="Bill"
            description={f ? (f.status === 'closed' ? 'Final. Corrections need a credit note.' : 'Balances come from posted charges and payments.') : undefined}
            action={f?.status === 'open' && can('folio.charge') ? <Button size="sm" onClick={() => setPanel('charge')}>Add charge</Button> : undefined}
          />
          {folio.isPending && <Loading rows={3} />}
          {folio.isError && <ErrorState message={errorMessage(folio.error)} onRetry={() => folio.refetch()} />}
          {f && (
            <>
              <dl className="grid grid-cols-2 gap-3 border-b border-line p-4 text-sm sm:grid-cols-4">
                <div><dt className="text-xs text-muted">Charges posted</dt><dd className="tabular font-semibold">{money(f.chargesMinor, currency)}</dd></div>
                <div><dt className="text-xs text-muted">Payments</dt><dd className="tabular font-semibold">{money(f.paymentsMinor, currency)}</dd></div>
                <div><dt className="text-xs text-muted">Refunded</dt><dd className="tabular font-semibold">{money(f.refundsMinor, currency)}</dd>{f.pendingRefundsMinor > 0 && <dd className="tabular text-xs text-warning">{money(f.pendingRefundsMinor, currency)} pending</dd>}</div>
                <div><dt className="text-xs text-muted">{f.balanceMinor < 0 ? 'Credit' : 'Balance due'}</dt><dd className={clsx('tabular font-semibold', f.balanceMinor > 0 && 'text-warning')}>{money(Math.abs(f.balanceMinor), currency)}</dd></div>
              </dl>
              {f.charges.length > 0 && (
                <Table caption="Posted charges">
                  <thead><tr><Th>Charge</Th><Th>Service date</Th><Th align="right">Net</Th><Th align="right">Tax</Th><Th align="right">Total</Th><Th /></tr></thead>
                  <tbody>
                    {f.charges.map((c) => (
                      <tr key={c.id}>
                        <Td>{c.description}</Td>
                        <Td className="whitespace-nowrap">{dateShort(c.serviceDate)}{c.businessDate !== c.serviceDate && <span className="block text-xs text-muted">Posted {dateShort(c.businessDate)}</span>}</Td>
                        <Td align="right">{money(c.netMinor, currency)}</Td>
                        <Td align="right">{money(c.taxMinor, currency)}</Td>
                        <Td align="right" className="font-medium">{money(c.grossMinor, currency)}</Td>
                        <Td align="right">{f.status === 'open' && !c.reversesChargeId && can('folio.charge_adjust') && <Button size="sm" variant="ghost" aria-label={`Correct ${c.description}`} onClick={() => setPanel({ correct: c })}>Correct</Button>}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
              {f.payments.length > 0 && (
                <Table caption="Payments" className="mt-1">
                  <thead><tr><Th>Payment</Th><Th>Reference</Th><Th>Received</Th><Th align="right">Amount</Th><Th align="right">Unapplied</Th><Th /></tr></thead>
                  <tbody>
                    {f.payments.map((p) => (
                      <tr key={p.id}>
                        <Td>{METHOD_LABEL[p.method] ?? p.method}</Td>
                        <Td className="text-muted">{p.reference ?? '—'}</Td>
                        <Td className="whitespace-nowrap">{dateTime(p.receivedAt, property.timezone)}</Td>
                        <Td align="right" className="font-medium">{money(p.amountMinor, currency)}</Td>
                        <Td align="right">{money(p.unallocatedMinor, currency)}</Td>
                        <Td align="right">{p.unallocatedMinor > 0 && can('payment.refund') && <Button size="sm" variant="ghost" onClick={() => setPanel({ refund: p })}>Refund</Button>}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
              {f.charges.length === 0 && f.payments.length === 0 && <EmptyState title="Nothing on this bill yet">Room charges post at day close or checkout.</EmptyState>}
              {f.invoices.length > 0 && (
                <div className="border-t border-line px-4 py-3 text-sm">
                  {f.invoices.map((inv) => (
                    <p key={inv.id} className="flex flex-wrap items-center justify-between gap-2 py-0.5">
                      <span>{inv.kind === 'credit_note' ? 'Credit note' : 'Invoice'} <span className="tabular font-medium">{inv.number}</span> · {money(inv.totalMinor, currency)} · {dateTime(inv.issuedAt, property.timezone)}</span>
                      <span className="flex items-center gap-1">
                        <a href={`/api${base}/invoices/${inv.id}/pdf`} className="inline-flex h-8 items-center rounded-[var(--radius-control)] px-2 text-sm font-medium text-primary hover:bg-subtle">
                          Download PDF
                        </a>
                        {inv.kind === 'invoice' && can('folio.charge_adjust') && <Button size="sm" variant="ghost" onClick={() => setPanel({ credit: inv })}>Issue credit note</Button>}
                      </span>
                    </p>
                  ))}
                </div>
              )}
            </>
          )}
        </Card>
      )}

      {r.items.length > 0 && <Card>
        <CardHeader title="Nightly schedule" description="The price saved when this was booked. Rate changes do not touch it." />
        <Table caption="Nightly schedule">
          <thead><tr><Th>Night</Th><Th>Status</Th><Th align="right">Rate</Th><Th align="right">Tax</Th><Th align="right">Total</Th><Th /></tr></thead>
          <tbody>
            {r.items.flatMap((i) => i.schedule.map((s) => ({ s, itemId: i.id }))).map(({ s, itemId }) => (
              <tr key={`${itemId}-${s.serviceDate}-${s.componentId}`}>
                <Td>{dateLabel(s.serviceDate)}</Td>
                <Td><Badge tone={s.status === 'posted' ? 'success' : s.status === 'cancelled' ? 'neutral' : 'info'}>{s.status === 'posted' ? 'Posted' : s.status === 'cancelled' ? 'Not charged' : 'Scheduled'}</Badge></Td>
                <Td align="right">{money(s.netMinor, currency)}</Td>
                <Td align="right">{money(s.taxMinor, currency)}</Td>
                <Td align="right">{money(s.grossMinor, currency)}</Td>
                <Td align="right">{s.status !== 'cancelled' && f?.status === 'open' && can('folio.charge_adjust') && <Button size="sm" variant="ghost" aria-label={`Correct rate for ${dateShort(s.serviceDate)}`} onClick={() => setPanel({ rate: { itemId, night: s } })}>Correct rate</Button>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>}

      {audit.data && audit.data.length > 0 && (
        <Card>
          <CardHeader title="History" description="Who did what, with reasons." />
          <ul className="divide-y divide-line/70">
            {audit.data.map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2 text-sm">
                <span>{a.action.replace(/[._]/g, ' ')}{a.reason ? `: ${a.reason}` : ''}</span>
                <span className="text-xs text-muted">{dateTime(a.at, property.timezone)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <CheckInDrawer open={panel === 'checkin'} r={r} onClose={() => setPanel(null)} />
      {panel === 'checkout' && f && <CheckOutDrawer r={r} folio={f} onClose={() => setPanel(null)} onCollect={(dueMinor) => { setCheckoutDueMinor(dueMinor); setPanel('payment'); }} />}
      {panel === 'payment' && f && <PaymentDrawer folio={f} owedMinor={checkoutDueMinor ?? stillToPayMinor} includesUncharged={checkoutDueMinor === null && scheduledMinor > 0} onClose={() => setPanel(null)} />}
      {panel === 'charge' && f && <ChargeDrawer folio={f} onClose={() => setPanel(null)} />}
      {panel === 'move' && item && <MoveDrawer r={r} onClose={() => setPanel(null)} />}
      {panel === 'cancel' && <CancelDrawer r={r} onClose={() => setPanel(null)} />}
      {panel && typeof panel === 'object' && 'refund' in panel && <RefundDrawer payment={panel.refund} onClose={() => setPanel(null)} currency={currency} />}
      {panel && typeof panel === 'object' && 'correct' in panel && f && <CorrectChargeDrawer charge={panel.correct} folio={f} onClose={() => setPanel(null)} />}
      {panel && typeof panel === 'object' && 'credit' in panel && f && <CreditNoteDrawer invoice={panel.credit} folio={f} onClose={() => setPanel(null)} />}
      {panel && typeof panel === 'object' && 'rate' in panel && <RateDrawer itemId={panel.rate.itemId} night={panel.rate.night} currency={currency} onClose={() => setPanel(null)} />}
    </div>
  );
}

function useRefresh() {
  const client = useQueryClient();
  return () => client.invalidateQueries();
}

function FooterButtons({ onClose, label, formId, loading, disabled, danger }: { onClose: () => void; label: string; formId: string; loading?: boolean; disabled?: boolean; danger?: boolean }) {
  return (
    <>
      <Button variant="ghost" onClick={onClose}>Back</Button>
      <Button variant={danger ? 'danger' : 'primary'} type="submit" form={formId} loading={loading} disabled={disabled}>{label}</Button>
    </>
  );
}

function CheckInDrawer({ open, r, onClose }: { open: boolean; r: ReservationDetail; onClose: () => void }) {
  const { base, can } = useSession();
  const refresh = useRefresh();
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => api(`${base}/reservations/${r.id}/check-in`, { body: { expectedVersion: r.version, overrideReason: reason.trim() || undefined } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  const notReady = r.items.flatMap((i) => i.rooms).filter((x) => x.condition !== 'ready');
  const mayOverride = can('reservation.check_in_override');
  const blocked = notReady.length > 0 && (!mayOverride || !reason.trim());
  return (
    <Drawer open={open} onOpenChange={(o) => !o && onClose()} title={`Check in ${r.guest.fullName}`} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="check-in" label="Check in" loading={mutation.isPending} disabled={blocked} />}>
      <form id="check-in" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        {notReady.length === 0 ? (
          <Notice tone="success">Room {r.items.flatMap((i) => i.rooms.map((x) => x.number)).join(', ')} is ready.</Notice>
        ) : mayOverride ? (
          <>
            <Notice tone="warning" title={`Room ${notReady.map((x) => x.number).join(', ')} is not ready`}>You can move the guest to a ready room, or check in anyway with a reason. The reason is kept on record.</Notice>
            <Field label="Reason for checking in to a room that is not ready" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
          </>
        ) : (
          <Notice tone="warning" title={`Room ${notReady.map((x) => x.number).join(', ')} is not ready`}>Ask housekeeping to finish, or ask a manager to approve. You can also move the guest to a ready room.</Notice>
        )}
      </form>
    </Drawer>
  );
}

function CheckOutDrawer({ r, folio, onClose, onCollect }: { r: ReservationDetail; folio: FolioView; onClose: () => void; onCollect: (dueMinor: number) => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const item = r.items[0];
  const [departure, setDeparture] = useState<string | undefined>(undefined);
  const [feeOn, setFeeOn] = useState(false);
  const [fee, setFee] = useState('');
  const [feeReason, setFeeReason] = useState('Early departure fee');
  const [buyerGstin, setBuyerGstin] = useState('');
  const preview = useQuery({
    queryKey: ['checkout-preview', r.id, departure, r.version, folio.version],
    queryFn: () => api<CheckoutPreview>(`${base}/reservations/${r.id}/checkout-preview${departure ? `?departure=${departure}` : ''}`),
  });
  const p = preview.data;
  const isReceivable = r.payerType !== 'guest';
  const early = p && item ? p.departure < item.checkOut : false;
  const feeMinor = feeOn ? parseRupees(fee) : null;
  const mutation = useMutation({
    mutationFn: () =>
      api(`${base}/reservations/${r.id}/check-out`, {
        body: {
          expectedVersion: r.version,
          disposition: isReceivable ? 'transfer_to_ar' : 'settled',
          departure: departure ?? p?.departure,
          earlyDepartureCharge: early && feeOn && feeMinor ? { netMinor: feeMinor, reason: feeReason } : undefined,
          buyerGstin: buyerGstin.trim() || undefined,
        },
      }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  const due = p?.balanceDueMinor ?? 0;
  const blocked = !isReceivable && due > 0 && !(early && feeOn);
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Check out ${r.guest.fullName}`} description="Earned charges post now. Day close will not charge them again." footer={<FooterButtons onClose={onClose} formId="check-out" label={isReceivable ? 'Check out and bill' : 'Check out'} loading={mutation.isPending} disabled={blocked || preview.isPending} />}>
      <form id="check-out" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error" title="Not checked out">{errorMessage(mutation.error)}</Notice>}
        {preview.isPending && <Loading rows={3} />}
        {preview.isError && <Notice tone="error">{errorMessage(preview.error)}</Notice>}
        {p && item && (
          <>
            <Field label="Departure date" hint={`Stay was booked until ${dateLabel(item.checkOut)}.`}>
              {(fp) => <Input {...fp} type="date" min={addDays(item.checkIn, 1)} max={item.checkOut} value={departure ?? p.departure} onChange={(e) => setDeparture(e.target.value)} />}
            </Field>
            <dl className="tabular flex flex-col gap-1.5 rounded-[var(--radius-control)] border border-line bg-canvas p-3 text-sm">
              <div className="flex justify-between"><dt className="text-muted">Already posted</dt><dd>{money(p.chargesMinor, folio.currency)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">Earned, posting now</dt><dd>{money(p.unpostedMinor, folio.currency)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">Paid</dt><dd>{money(p.paymentsMinor, folio.currency)}</dd></div>
              <div className="mt-1 flex justify-between border-t border-line pt-1.5 font-semibold"><dt>{due < 0 ? 'Credit to refund' : isReceivable ? `Bill to ${PAYER_LABEL[r.payerType]}` : 'To collect'}</dt><dd>{money(Math.abs(due), folio.currency)}</dd></div>
            </dl>
            {early && p.cancelledNights.length > 0 && (
              <Notice tone="info" title={`Leaving ${p.cancelledNights.length} night${p.cancelledNights.length === 1 ? '' : 's'} early`}>
                Those nights will not be charged and the room goes back on sale.
                <label className="mt-2 flex items-center gap-2 font-medium"><input type="checkbox" checked={feeOn} onChange={(e) => setFeeOn(e.target.checked)} /> Charge a fee under the agreed policy</label>
                {feeOn && (
                  <div className="mt-2 grid grid-cols-2 gap-2 text-ink">
                    <Field label="Fee before tax (₹)" error={fee && feeMinor === null ? 'Enter an amount' : undefined}>{(fp) => <Input {...fp} inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />}</Field>
                    <Field label="Reason">{(fp) => <Input {...fp} value={feeReason} onChange={(e) => setFeeReason(e.target.value)} />}</Field>
                  </div>
                )}
              </Notice>
            )}
            {blocked && (
              <Notice tone="warning" title="Balance due" action={<Button size="sm" onClick={() => onCollect(due)}>Collect</Button>}>
                Collect {money(due, folio.currency)} before checking out.
              </Notice>
            )}
            {due < 0 && !isReceivable && <Notice tone="warning" title="The guest has a credit">Refund it from the bill before checking out.</Notice>}
            {isReceivable && <Notice tone="info">This balance stays open as a receivable from {r.companyName ?? PAYER_LABEL[r.payerType]}.</Notice>}
          </>
        )}
        <Field label="Guest GSTIN (optional)" hint="For a business guest who claims input tax credit. Printed on the invoice, which cannot be changed later.">
          {(p) => <Input {...p} value={buyerGstin} maxLength={15} autoCapitalize="characters" spellCheck={false} onChange={(e) => setBuyerGstin(e.target.value.toUpperCase())} />}
        </Field>
      </form>
    </Drawer>
  );
}

/** `owedMinor` is what the guest still has to pay, including nights not charged yet, not only what is on the bill. */
function PaymentDrawer({ folio, owedMinor, includesUncharged, onClose }: { folio: FolioView; owedMinor: number; includesUncharged: boolean; onClose: () => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const owed = Math.max(0, owedMinor);
  const [amount, setAmount] = useState(owed ? rupeesInput(owed) : '');
  const [method, setMethod] = useState('upi');
  const [reference, setReference] = useState('');
  const [keepCredit, setKeepCredit] = useState(false);
  const keyRef = useRef(newKey());
  const minor = parseRupees(amount);
  const tooLarge = minor !== null && minor > MAX_PAYMENT_MINOR;
  // Paying ahead is allowed, as a deposit for charges to come, but only on purpose.
  const extraMinor = minor !== null && !tooLarge ? minor - owed : 0;
  const description = owedMinor > 0 ? `Still to pay ${money(owedMinor, folio.currency)}` : folio.balanceMinor < 0 ? `Credit ${money(-folio.balanceMinor, folio.currency)}` : 'Nothing to pay';
  const mutation = useMutation({
    mutationFn: () => api(`${base}/folios/${folio.id}/payments`, { body: { method, amountMinor: minor, reference: reference.trim() || undefined, idempotencyKey: keyRef.current } }),
    onSuccess: () => { void refresh(); onClose(); },
    onError: (e) => { if (e instanceof ApiError && e.status !== 0) keyRef.current = newKey(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Collect payment" description={description} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="payment" label="Record payment" loading={mutation.isPending} disabled={!minor || tooLarge || (extraMinor > 0 && !keepCredit)} />}>
      <form id="payment" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error" title="Payment not recorded" action={mutation.error instanceof ApiError && mutation.error.code === 'shift_required' ? <Link className="text-sm font-medium underline" href="/finance/cash-desk">Open shift</Link> : undefined}>{errorMessage(mutation.error)}</Notice>}
        {includesUncharged && owedMinor > 0 && <p className="text-xs text-muted">This includes nights that are not charged yet.</p>}
        <Field label="Amount (₹)" required error={amount && minor === null ? 'Enter an amount like 2500 or 2500.50' : tooLarge ? `One payment can be at most ${money(MAX_PAYMENT_MINOR, folio.currency)}. Record larger amounts in parts.` : undefined}>{(p) => <Input {...p} inputMode="decimal" autoFocus value={amount} onChange={(e) => { setAmount(e.target.value); setKeepCredit(false); }} />}</Field>
        {extraMinor > 0 && (
          <Notice tone="warning" title={`${money(extraMinor, folio.currency)} more than the guest owes`}>
            The extra stays on the bill as credit until it is used or refunded.
            <label className="mt-2 flex items-center gap-2 font-medium"><input type="checkbox" checked={keepCredit} onChange={(e) => setKeepCredit(e.target.checked)} /> Keep the extra {money(extraMinor, folio.currency)} as credit</label>
          </Notice>
        )}
        <Field label="Method">
          {(p) => (
            <Select {...p} value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="upi">UPI</option>
              <option value="cash">Cash</option>
              <option value="card_terminal">Card terminal</option>
              <option value="bank_transfer">Bank transfer</option>
            </Select>
          )}
        </Field>
        {method !== 'cash' && <Field label="Reference" hint="Transaction or terminal reference. Never enter card numbers.">{(p) => <Input {...p} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field>}
      </form>
    </Drawer>
  );
}

function ChargeDrawer({ folio, onClose }: { folio: FolioView; onClose: () => void }) {
  const { base, property } = useSession();
  const refresh = useRefresh();
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [serviceDate, setServiceDate] = useState(property.businessDate);
  // Each purchase line gets its own identity. A retry reuses it; a second purchase does not.
  const lineId = useRef(crypto.randomUUID());
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/folios/${folio.id}/addons`, { body: { sourceLineId: lineId.current, description, netMinor: minor, serviceDate } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Add charge" width="max-w-md" footer={<FooterButtons onClose={onClose} formId="charge" label="Post charge" loading={mutation.isPending} disabled={!minor || !description.trim()} />}>
      <form id="charge" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="What was it for" required>{(p) => <Input {...p} autoFocus value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Laundry" />}</Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount before tax (₹)" required error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
          <Field label="Service date">{(p) => <Input {...p} type="date" value={serviceDate} onChange={(e) => setServiceDate(e.target.value)} />}</Field>
        </div>
      </form>
    </Drawer>
  );
}

function RefundDrawer({ payment, onClose, currency }: { payment: FolioView['payments'][number]; onClose: () => void; currency: string }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const [amount, setAmount] = useState(rupeesInput(payment.unallocatedMinor));
  const [reason, setReason] = useState('');
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/payments/${payment.id}/refunds`, { body: { amountMinor: minor, reason } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Request refund" description={`Up to ${money(payment.unallocatedMinor, currency)} is unapplied on this payment. Cash balances do not change until the refund completes.`} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="refund" label="Request refund" loading={mutation.isPending} disabled={!minor || !reason.trim()} />}>
      <form id="refund" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Amount (₹)" required>{(p) => <Input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </form>
    </Drawer>
  );
}

/** The original charge stays on the bill. A correction is a new line that points back at it. */
function CorrectChargeDrawer({ charge, folio, onClose }: { charge: Charge; folio: FolioView; onClose: () => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const standing = charge.netMinor + folio.charges.filter((c) => c.reversesChargeId === charge.id).reduce((s, c) => s + c.netMinor, 0);
  const [mode, setMode] = useState<'reverse' | 'reduce' | 'increase'>('reverse');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const key = useRef(newKey());
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () =>
      mode === 'reverse'
        ? api(`${base}/charges/${charge.id}/reverse`, { body: { reason } })
        : api(`${base}/charges/${charge.id}/adjust`, { body: { deltaNetMinor: mode === 'reduce' ? -(minor as number) : minor, reason, idempotencyKey: key.current } }),
    onSuccess: () => { void refresh(); onClose(); },
    onError: (e) => { if (e instanceof ApiError && e.status !== 0) key.current = newKey(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Correct this charge" description={`${charge.description}. ${money(standing, folio.currency)} before tax stands today. Tax follows the rates saved on the charge.`} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="correct" label="Post correction" loading={mutation.isPending} disabled={!reason.trim() || (mode !== 'reverse' && !minor)} />}>
      <form id="correct" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error" title="Nothing was posted">{errorMessage(mutation.error)}</Notice>}
        <Field label="What needs to change">{(p) => <Select {...p} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}><option value="reverse">Remove all of it</option><option value="reduce">Reduce it</option><option value="increase">Increase it</option></Select>}</Field>
        {mode !== 'reverse' && <Field label="By how much, before tax (₹)" required error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>}
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </form>
    </Drawer>
  );
}

function CreditNoteDrawer({ invoice, folio, onClose }: { invoice: Invoice; folio: FolioView; onClose: () => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const charges = folio.charges.filter((c) => !c.reversesChargeId && c.grossMinor > 0);
  const [chargeId, setChargeId] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const key = useRef(newKey());
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/invoices/${invoice.id}/credit-notes`, { body: { chargeId: chargeId || undefined, netMinor: minor, reason, idempotencyKey: key.current } }),
    onSuccess: () => { void refresh(); onClose(); },
    onError: (e) => { if (e instanceof ApiError && e.status !== 0) key.current = newKey(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Issue a credit note" description={`Against invoice ${invoice.number}, which stays exactly as issued. The note gets its own number.`} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="credit" label="Issue credit note" loading={mutation.isPending} disabled={!minor || !reason.trim()} />}>
      <form id="credit" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error" title="Not issued">{errorMessage(mutation.error)}</Notice>}
        <Field label="Credit for" hint="Each part reverses the revenue and tax of the charge it comes from.">{(p) => <Select {...p} value={chargeId} onChange={(e) => setChargeId(e.target.value)}><option value="">The largest charges first</option>{charges.map((c) => <option key={c.id} value={c.id}>{c.description}, {money(c.netMinor, folio.currency)}</option>)}</Select>}</Field>
        <Field label="Amount before tax (₹)" required error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </form>
    </Drawer>
  );
}

function RateDrawer({ itemId, night, currency, onClose }: { itemId: string; night: Night; currency: string; onClose: () => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const [amount, setAmount] = useState(rupeesInput(night.netMinor));
  const [reason, setReason] = useState('');
  const minor = parseRupees(amount);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/items/${itemId}/nightly-rate`, { body: { serviceDate: night.serviceDate, netMinor: minor, reason, componentId: night.componentId } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  const posted = night.status === 'posted';
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={`Correct the rate for ${dateLabel(night.serviceDate)}`} description={posted ? 'This night is already charged, so the difference posts as a linked adjustment today. A closed day stays as it was.' : 'This night is not charged yet, so it will simply charge at the new rate.'} width="max-w-md" footer={<FooterButtons onClose={onClose} formId="rate" label="Save rate" loading={mutation.isPending} disabled={!minor || minor === night.netMinor || !reason.trim()} />}>
      <form id="rate" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error" title="Nothing changed">{errorMessage(mutation.error)}</Notice>}
        <Field label="Rate before tax (₹)" required hint={`Now ${money(night.netMinor, currency)}. Tax stays at the rates saved on this night.`} error={amount && minor === null ? 'Enter an amount' : undefined}>{(p) => <Input {...p} inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Reason" required>{(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </form>
    </Drawer>
  );
}

function MoveDrawer({ r, onClose }: { r: ReservationDetail; onClose: () => void }) {
  const { base, propertyId } = useSession();
  const refresh = useRefresh();
  const item = r.items[0] as ReservationDetail['items'][number];
  const [checkIn, setCheckIn] = useState(item.checkIn);
  const [checkOut, setCheckOut] = useState(item.checkOut);
  const [roomId, setRoomId] = useState('');
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`) });
  const rooms = catalog.data?.rooms.filter((x) => x.roomTypeId === item.roomTypeId) ?? [];
  const mutation = useMutation({
    mutationFn: () => api(`${base}/items/${item.id}/move`, { body: { expectedVersion: item.version, checkIn: checkIn !== item.checkIn ? checkIn : undefined, checkOut: checkOut !== item.checkOut ? checkOut : undefined, roomId: roomId || undefined } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  const checkedIn = item.status === 'checked_in';
  const changed = checkIn !== item.checkIn || checkOut !== item.checkOut || roomId !== '';
  const submit = (e: FormEvent) => { e.preventDefault(); mutation.mutate(); };
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Change stay" description="Availability is checked when you save. If it fails, the current stay stays exactly as it is. Nights kept keep their price; new nights use today's rate." width="max-w-md" footer={<FooterButtons onClose={onClose} formId="move" label="Save change" loading={mutation.isPending} disabled={!changed || checkOut <= checkIn} />}>
      <form id="move" className="flex flex-col gap-3" onSubmit={submit}>
        {mutation.isError && <Notice tone="error" title="Nothing changed">{errorMessage(mutation.error)}</Notice>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Check-in" hint={checkedIn ? 'Guest is in house' : undefined}>{(p) => <Input {...p} type="date" disabled={checkedIn} value={checkIn} onChange={(e) => setCheckIn(e.target.value)} />}</Field>
          <Field label="Check-out" error={checkOut <= checkIn ? 'Must be after check-in' : undefined}>{(p) => <Input {...p} type="date" value={checkOut} onChange={(e) => setCheckOut(e.target.value)} />}</Field>
        </div>
        {item.productKind === 'room_type' && (
          <Field label="Move to room" hint="Choosing a room promises it to the guest.">
            {(p) => (
              <Select {...p} value={roomId} onChange={(e) => setRoomId(e.target.value)}>
                <option value="">Keep current room if possible</option>
                {rooms.map((x) => <option key={x.id} value={x.id}>Room {x.number}{x.condition !== 'ready' ? ` (${CONDITION_LABEL[x.condition]?.toLowerCase()})` : ''}</option>)}
              </Select>
            )}
          </Field>
        )}
      </form>
    </Drawer>
  );
}

function CancelDrawer({ r, onClose }: { r: ReservationDetail; onClose: () => void }) {
  const { base } = useSession();
  const refresh = useRefresh();
  const [reason, setReason] = useState('');
  const [noShow, setNoShow] = useState(false);
  const mutation = useMutation({
    mutationFn: () => api(`${base}/reservations/${r.id}/cancel`, { body: { expectedVersion: r.version, reason, noShow } }),
    onSuccess: () => { void refresh(); onClose(); },
  });
  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title="Cancel reservation" description="This releases only this booking's nights. Other bookings and blocks on those rooms stay in place." width="max-w-md" footer={<FooterButtons danger onClose={onClose} formId="cancel" label={noShow ? 'Mark no-show' : 'Cancel reservation'} loading={mutation.isPending} disabled={!reason.trim()} />}>
      <form id="cancel" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
        {mutation.isError && <Notice tone="error">{errorMessage(mutation.error)}</Notice>}
        <Field label="Reason" required>{(p) => <Input {...p} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={noShow} onChange={(e) => setNoShow(e.target.checked)} /> The guest did not arrive (no-show)</label>
      </form>
    </Drawer>
  );
}

export default function ReservationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense fallback={<Card><Loading rows={8} /></Card>}>
      <Detail id={id} />
    </Suspense>
  );
}
