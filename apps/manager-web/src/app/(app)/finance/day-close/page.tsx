'use client';

import type { CloseCheck, CloseSnapshot } from '@stayops/services';
import { Badge, Button, Card, CardHeader, ErrorState, Field, Input, Loading, Notice, PageHeader, Stat, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { useState } from 'react';
import { api, ApiError, errorMessage } from '@/lib/api';
import { dateLabel, money, percent } from '@/lib/format';
import { useSession } from '@/lib/session';

/** Same minimum the API enforces. */
const MIN_REASON = 10;
const itemKey = (code: string, ref: string) => `${code}:${ref}`;

interface Overview {
  businessDate: string;
  checks: CloseCheck[];
  runs: Array<{ id: string; businessDate: string; status: string; finishedAt: string | null; error: string | null; waivers: Record<string, string> }>;
}

const SEVERITY = { blocking: { label: 'Must fix', tone: 'danger' }, warning: { label: 'Reason needed', tone: 'warning' }, info: { label: 'For information', tone: 'neutral' } } as const;

export default function DayClosePage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['day-close', propertyId], queryFn: () => api<Overview>(`${base}/day-close`), refetchInterval: 10_000 });
  const [waivers, setWaivers] = useState<Record<string, string>>({});
  const [viewing, setViewing] = useState<string | null>(null);
  const snapshot = useQuery({ queryKey: ['snapshot', propertyId, viewing], queryFn: () => api<CloseSnapshot>(`${base}/day-close/${viewing}`), enabled: Boolean(viewing) });

  const run = useMutation({
    mutationFn: (businessDate: string) => api<{ nextBusinessDate: string; businessDate: string }>(`${base}/day-close`, { body: { businessDate, waivers } }),
    onSuccess: (result) => {
      setWaivers({});
      setViewing(result.businessDate);
      return client.invalidateQueries();
    },
  });

  if (query.isPending) return <Card><Loading label="Checking the day" rows={8} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  const d = query.data;
  // Closing past a failed check is the owner's decision, and each reason has to say why.
  const canWaive = can('day_close.waive');
  const reasoned = (key: string) => (waivers[key]?.trim().length ?? 0) >= MIN_REASON;
  // Overdue departures and unpaid balances block, unless the owner gives a reason for each one.
  const blocking = d.checks.filter((c) => c.severity === 'blocking' && !(canWaive && c.waivablePerItem && c.refs.every((ref) => reasoned(itemKey(c.code, ref)))));
  const warnings = d.checks.filter((c) => c.severity === 'warning');
  const missing = warnings.filter((c) => !reasoned(c.code));
  const canRun = can('day_close.run') && blocking.length === 0 && (warnings.length === 0 || (canWaive && missing.length === 0));
  const c = property.currency;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Day close" description={`Open business date: ${dateLabel(d.businessDate)}. A closed day is never rewritten. Later corrections post to an open day and keep their service date.`} />

      {run.isError && (
        <Notice tone="error" title="The day was not closed. It can be run again safely.">
          {errorMessage(run.error)}
          {run.error instanceof ApiError && run.error.code === 'waiver_required' && ' Fill in the reasons below.'}
        </Notice>
      )}

      <Card>
        <CardHeader title={`Checks for ${dateLabel(d.businessDate)}`} description="Run these as often as you like. Nothing is posted until you close." />
        {d.checks.length === 0 ? (
          <p className="flex items-center gap-2 p-4 text-sm font-medium text-success"><CheckCircle2 aria-hidden className="size-4" />Everything is in order.</p>
        ) : (
          <ul className="divide-y divide-line/70">
            {d.checks.map((check) => {
              const sev = SEVERITY[check.severity];
              return (
                <li key={check.code} className="grid gap-2 px-4 py-3 md:grid-cols-[1fr_22rem] md:items-center md:gap-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={sev.tone}>{sev.label}</Badge>
                    <span className="text-sm font-medium">{check.message}</span>
                    {check.count > 1 && <span className="tabular text-xs text-muted">({check.count})</span>}
                  </div>
                  {check.waivablePerItem && canWaive && (
                    <ul className="flex flex-col gap-2 md:col-span-2">
                      {check.refs.map((ref) => {
                        const detail = check.details?.[ref];
                        const key = itemKey(check.code, ref);
                        return (
                          <li key={ref} className="grid gap-2 rounded-[var(--radius-control)] border border-line p-3 md:grid-cols-[1fr_22rem] md:items-center">
                            <p className="text-sm">
                              <span className="font-medium">{detail?.label ?? ref}</span>
                              <span className="text-muted"> · {ref}</span>
                              {detail && (
                                <span className="block text-xs font-medium text-danger">
                                  {detail.daysOverdue === 1 ? '1 day overdue' : `${detail.daysOverdue} days overdue`}
                                  {detail.amountMinor > 0 && ` · ${money(detail.amountMinor, property.currency)} due`}
                                </span>
                              )}
                            </p>
                            <Field label="Reason to close past this one" hint={`At least ${MIN_REASON} characters. Recorded with your name.`}>
                              {(p) => <Input {...p} value={waivers[key] ?? ''} onChange={(e) => setWaivers((w) => ({ ...w, [key]: e.target.value }))} placeholder="Why this can wait" />}
                            </Field>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {check.severity === 'warning' && canWaive && (
                    <Field label="Reason to close anyway" hint={`At least ${MIN_REASON} characters. Recorded with your name.`}>
                      {(p) => <Input {...p} value={waivers[check.code] ?? ''} onChange={(e) => setWaivers((w) => ({ ...w, [check.code]: e.target.value }))} placeholder="Why this can wait" />}
                    </Field>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {can('day_close.run') && (
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-4 py-3">
            {blocking.length > 0 && <span className="text-sm font-medium text-danger">Fix the items marked must fix first.</span>}
            {blocking.length === 0 && warnings.length > 0 && !canWaive && <span className="text-sm text-muted">Fix these checks, or ask the owner to close the day past them.</span>}
            {blocking.length === 0 && canWaive && missing.length > 0 && <span className="text-sm text-muted">{missing.length} reason{missing.length === 1 ? '' : 's'} still needed.</span>}
            <Button variant="primary" loading={run.isPending} disabled={!canRun} onClick={() => run.mutate(d.businessDate)}>
              Close {dateLabel(d.businessDate)}
            </Button>
          </div>
        )}
      </Card>

      {viewing && snapshot.data && <Snapshot data={snapshot.data} currency={c} />}
      {viewing && snapshot.isPending && <Card><Loading rows={4} /></Card>}

      <Card>
        <CardHeader title="Closed days" />
        {d.runs.filter((r) => r.status === 'closed').length === 0 ? (
          <p className="p-4 text-sm text-muted">No days closed yet.</p>
        ) : (
          <ul className="divide-y divide-line/70">
            {d.runs.filter((r) => r.status === 'closed').slice(0, 30).map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                <span className="font-medium">{dateLabel(r.businessDate)}{Object.keys(r.waivers ?? {}).length > 0 && <Badge tone="warning" className="ml-2">{Object.keys(r.waivers).length} waived</Badge>}</span>
                <Button size="sm" variant="ghost" aria-pressed={viewing === r.businessDate} onClick={() => setViewing(r.businessDate)}>View report</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function Snapshot({ data, currency }: { data: CloseSnapshot; currency: string }) {
  const tied = data.controlTotals.journalDebitMinor === data.controlTotals.journalCreditMinor;
  return (
    <Card>
      <CardHeader title={`Close report for ${dateLabel(data.businessDate)}`} description="Saved as it was at close. Later corrections do not change this." action={<Badge tone={tied ? 'success' : 'danger'}>{tied ? 'Reconciled to ledger' : 'Does not reconcile'}</Badge>} />
      <div className="grid grid-cols-2 gap-3 p-4 lg:grid-cols-4">
        <Stat label="Occupancy" value={percent(data.occupancyBp)} sub={`${data.occupiedRoomNights} of ${data.availableRoomNights} rooms`} />
        <Stat label="Room revenue (net)" value={money(data.roomRevenueNetMinor, currency)} sub={`ADR ${money(data.adrMinor, currency)}${data.priorDateRoomRevenueNetMinor ? `. Plus ${money(data.priorDateRoomRevenueNetMinor, currency)} for earlier nights` : ''}`} />
        <Stat label="RevPAR" value={money(data.revparMinor, currency)} />
        <Stat label="Collections" value={money(data.collectionsNetMinor, currency)} sub="Money received, not revenue" />
      </div>
      <Table caption="Ledger postings for this date">
        <thead><tr><Th>Account</Th><Th align="right">Debit</Th><Th align="right">Credit</Th></tr></thead>
        <tbody>
          {data.ledger.map((l) => (
            <tr key={l.code}>
              <Td>{l.name}</Td>
              <Td align="right">{money(l.debitMinor, currency)}</Td>
              <Td align="right">{money(l.creditMinor, currency)}</Td>
            </tr>
          ))}
          <tr>
            <Td className="font-semibold">Control total</Td>
            <Td align="right" className="font-semibold">{money(data.controlTotals.journalDebitMinor, currency)}</Td>
            <Td align="right" className="font-semibold">{money(data.controlTotals.journalCreditMinor, currency)}</Td>
          </tr>
        </tbody>
      </Table>
      {Object.keys(data.waivers).length > 0 && (
        <div className="border-t border-line px-4 py-3 text-sm">
          <p className="font-medium">Reasons recorded at close</p>
          <ul className="mt-1 list-disc pl-5 text-muted">{Object.entries(data.waivers).map(([code, reason]) => <li key={code}>{code.replace(/_/g, ' ')}: {reason}</li>)}</ul>
        </div>
      )}
    </Card>
  );
}
