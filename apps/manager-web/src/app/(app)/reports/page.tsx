'use client';

import { addDays } from '@stayops/domain';
import type { SalesReport, WaiverSummary } from '@stayops/services';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Stat, Table, Td, Th, clsx } from '@stayops/ui';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { BarChart } from '@/components/bar-chart';
import { api, errorMessage } from '@/lib/api';
import { dateLabel, dateTime, METHOD_LABEL, money, percent, SOURCE_LABEL } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Funnel {
  sessions: number;
  searches: number;
  results: number;
  checkouts: number;
  confirmedBookings: number;
  coverage: string;
}

function presets(today: string) {
  const start = today.slice(0, 8) + '01';
  return [
    { key: '7', label: 'Last 7 days', from: addDays(today, -6), to: addDays(today, 1) },
    { key: '14', label: 'Last 14 days', from: addDays(today, -13), to: addDays(today, 1) },
    { key: 'month', label: 'This month', from: start, to: addDays(today, 1) },
  ];
}

function Definition({ term, children }: { term: string; children: string }) {
  return (
    <div>
      <dt className="text-xs font-semibold">{term}</dt>
      <dd className="text-xs text-muted">{children}</dd>
    </div>
  );
}

export default function ReportsPage() {
  const { base, propertyId, property, can } = useSession();
  const today = property.businessDate;
  const options = useMemo(() => presets(today), [today]);
  const [from, setFrom] = useState((options[1] ?? options[0])?.from as string);
  const [to, setTo] = useState((options[1] ?? options[0])?.to as string);
  const c = property.currency;

  const query = useQuery({
    queryKey: ['sales', propertyId, from, to],
    queryFn: () => api<SalesReport>(`${base}/reports/sales?from=${from}&to=${to}`),
    enabled: to > from,
    placeholderData: (prev) => prev,
  });
  const funnel = useQuery({
    queryKey: ['funnel', propertyId, from, to],
    queryFn: () => api<Funnel | null>(`${base}/website/funnel?from=${from}&to=${addDays(to, -1)}&excludeSource=external_website`),
    enabled: can('website.read') && to > from,
  });
  const externalWebsite = useQuery({
    queryKey: ['funnel', propertyId, from, to, 'external_website'],
    queryFn: () => api<Funnel | null>(`${base}/website/funnel?from=${from}&to=${addDays(to, -1)}&source=external_website`),
    enabled: can('website.read') && to > from,
  });

  const waived = useQuery({ queryKey: ['waivers', propertyId], queryFn: () => api<WaiverSummary>(`${base}/day-close-waivers`) });

  const r = query.data;
  const rupeesAxis = (v: number) => `₹${v >= 100_00_000 ? `${(v / 100_00_000).toFixed(1)}L` : v >= 100_000 ? `${(v / 100_000).toFixed(0)}k` : String(Math.round(v / 100))}`;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title="Reports"
        description={r ? `${dateLabel(r.from)} to ${dateLabel(addDays(r.to, -1))} · ${r.timezone} · as of business date ${dateLabel(r.asOfBusinessDate)}` : undefined}
        action={<a href={`/api${base}/reports/sales.csv?from=${from}&to=${to}`} className="inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] border border-line-strong bg-surface px-4 text-sm font-medium hover:bg-subtle"><Download aria-hidden className="size-4" />Export CSV</a>}
      />
      <div className="flex flex-wrap items-end gap-2">
        {options.map((o) => {
          const on = o.from === from && o.to === to;
          return (
            <Button key={o.key} size="md" aria-pressed={on} className={clsx(on && 'border-primary bg-primary-tint text-primary')} onClick={() => { setFrom(o.from); setTo(o.to); }}>
              {o.label}
            </Button>
          );
        })}
        <Field label="From" className="w-40">{(p) => <Input {...p} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
        <Field label="To (not including)" className="w-40" error={to <= from ? 'Must be after From' : undefined}>{(p) => <Input {...p} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
      </div>

      {query.isPending && <Card><Loading label="Building report" rows={8} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {r && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Occupancy" value={percent(r.occupancyBp)} sub={`${r.occupiedRoomNights} of ${r.availableRoomNights} room nights`} />
            <Stat label="ADR" value={money(r.adrMinor, c)} sub="Room revenue per occupied night" />
            <Stat label="RevPAR" value={money(r.revparMinor, c)} sub="Room revenue per available night" />
            <Stat label="Operational profit" value={money(r.operationalProfitMinor, c)} sub="Not statutory profit" />
          </div>
          {waived.data && (
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat
                label="Waived checks"
                value={waived.data.last30Days}
                sub={waived.data.consecutiveDays > 1 ? `Last 30 days · ${waived.data.consecutiveDays} closes in a row` : 'Day close checks closed past, last 30 days'}
                href="/finance/day-close"
                {...(waived.data.consecutiveDays >= 3 ? { tone: 'danger' as const } : waived.data.last30Days > 0 ? { tone: 'warning' as const } : {})}
              />
            </div>
          )}

          <Card>
            <CardHeader title="Three different figures" description="Booked, earned and collected money are not the same thing, so they are never added together." />
            <dl className="tabular grid gap-4 p-4 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted">Booked in this period (net)</dt>
                <dd className="text-lg font-semibold">{money(r.bookedRevenueNetMinor, c)}</dd>
                <dd className="text-xs text-muted">{r.reservationsBooked} reservations, {r.reservationsCancelled} cancelled, {r.reservationsNoShow} no-show. {money(r.cancelledBookedNetMinor, c)} cancelled value is excluded.</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Earned from stays in this period (net)</dt>
                <dd className="text-lg font-semibold">{money(r.recognizedRoomRevenueNetMinor + r.recognizedAddonRevenueNetMinor + r.recognizedPolicyRevenueNetMinor, c)}</dd>
                <dd className="text-xs text-muted">Rooms {money(r.recognizedRoomRevenueNetMinor, c)}, add-ons {money(r.recognizedAddonRevenueNetMinor, c)}, fees {money(r.recognizedPolicyRevenueNetMinor, c)}. Tax of {money(r.taxCollectedMinor, c)} is separate.</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Collected in this period</dt>
                <dd className="text-lg font-semibold">{money(r.collectionsNetMinor, c)}</dd>
                <dd className="text-xs text-muted">After {money(r.refundsMinor, c)} in completed refunds. Deposits count here before they are earned.</dd>
              </div>
            </dl>
          </Card>

          <Card className="p-4">
            <div className="grid gap-6 lg:grid-cols-2">
              <BarChart title="Rooms occupied per night" data={r.daily.map((d) => ({ date: d.date, value: d.occupied, label: `${d.occupied} of ${d.available} rooms` }))} formatAxis={(v) => String(v)} />
              <BarChart title="Room revenue per night (net)" data={r.daily.map((d) => ({ date: d.date, value: d.roomRevenueMinor, label: money(d.roomRevenueMinor, c) }))} formatAxis={rupeesAxis} />
            </div>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Channel mix" description="Reservations booked in this period, by source." />
              {r.channelMix.length === 0 ? (
                <EmptyState title="No bookings in this period" />
              ) : (
                <Table caption="Channel mix">
                  <thead><tr><Th>Source</Th><Th align="right">Bookings</Th><Th align="right">Nights</Th><Th align="right">Booked (net)</Th></tr></thead>
                  <tbody>
                    {r.channelMix.map((m) => (
                      <tr key={m.source}>
                        <Td>{SOURCE_LABEL[m.source] ?? m.source}</Td>
                        <Td align="right">{m.reservations}</Td>
                        <Td align="right">{m.roomNights}</Td>
                        <Td align="right" className="font-medium">{money(m.bookedNetMinor, c)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
            <Card>
              <CardHeader title="Money in and owed" />
              <Table caption="Collections and balances">
                <tbody>
                  {Object.entries(r.collectionsByMethod).map(([m, v]) => (
                    <tr key={m}><Td>{METHOD_LABEL[m] ?? m}</Td><Td align="right">{money(v, c)}</Td></tr>
                  ))}
                  <tr><Td className="font-medium">Receivable outstanding</Td><Td align="right" className="font-medium">{money(r.receivableOutstandingMinor, c)}</Td></tr>
                  <tr><Td className="font-medium">Payable outstanding</Td><Td align="right" className="font-medium">{money(r.payableOutstandingMinor, c)}</Td></tr>
                  <tr><Td className="font-medium">Expenses</Td><Td align="right" className="font-medium">{money(r.expensesMinor, c)}</Td></tr>
                  <tr><Td className="pl-6 text-muted">of which channel commissions</Td><Td align="right" className="text-muted">{money(r.commissionsMinor, c)}</Td></tr>
                </tbody>
              </Table>
              <p className="px-4 py-3 text-xs text-muted">{r.profitCoverageNote}</p>
            </Card>
          </div>

          {can('website.read') && (
            <Card>
              <CardHeader title="Website funnel" description="Measured visits to this hotel's booking site. People who decline analytics are not counted." action={<Badge tone="brass">Consented sessions</Badge>} />
              {funnel.isPending && <Loading rows={2} />}
              {funnel.data && (
                <dl className="tabular grid grid-cols-2 gap-3 p-4 text-sm sm:grid-cols-5">
                  <div><dt className="text-xs text-muted">Sessions</dt><dd className="text-lg font-semibold">{funnel.data.sessions}</dd></div>
                  <div><dt className="text-xs text-muted">Searched</dt><dd className="text-lg font-semibold">{funnel.data.searches}</dd></div>
                  <div><dt className="text-xs text-muted">Saw rooms</dt><dd className="text-lg font-semibold">{funnel.data.results}</dd></div>
                  <div><dt className="text-xs text-muted">Reached checkout</dt><dd className="text-lg font-semibold">{funnel.data.checkouts}</dd></div>
                  <div><dt className="text-xs text-muted">Confirmed bookings</dt><dd className="text-lg font-semibold">{funnel.data.confirmedBookings}</dd></div>
                </dl>
              )}
              {externalWebsite.data && (
                <p className="px-4 pb-3 text-sm"><span className="font-semibold">{externalWebsite.data.sessions}</span> consented visits came from the connected hotel website. A person visiting both sites is counted once on each site.</p>
              )}
              <p className="px-4 pb-3 text-xs text-muted">Website sessions and offline inquiries are different measures and are not added together. OTA impressions are unavailable: the channel does not supply them here.</p>
            </Card>
          )}

          <details className="rounded-[var(--radius-card)] border border-line bg-surface p-4">
            <summary className="text-sm font-semibold">What these numbers mean</summary>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2">
              <Definition term="Available room nights">{r.definitions.availableRoomNights}</Definition>
              <Definition term="Occupied room nights">{r.definitions.occupiedRoomNights}</Definition>
              <Definition term="Occupancy">{r.definitions.occupancy}</Definition>
              <Definition term="ADR">{r.definitions.adr}</Definition>
              <Definition term="RevPAR">{r.definitions.revpar}</Definition>
              <Definition term="Booked revenue">{r.definitions.bookedRevenue}</Definition>
              <Definition term="Recognized revenue">{r.definitions.recognizedRevenue}</Definition>
              <Definition term="Collections">{r.definitions.collections}</Definition>
              <Definition term="Operational profit">{r.definitions.operationalProfit}</Definition>
            </dl>
            <p className="mt-3 text-xs text-muted">Generated {dateTime(r.generatedAt, property.timezone)}</p>
          </details>
          {query.isFetching && <Notice tone="info">Refreshing…</Notice>}
        </>
      )}
    </div>
  );
}
