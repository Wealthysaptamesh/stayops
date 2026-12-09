'use client';

import type { TaxSettings } from '@stayops/services';
import { Button, Card, CardHeader, ErrorState, Field, Input, Loading, Notice, PageHeader } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateLabel } from '@/lib/format';
import { useSession } from '@/lib/session';

/** One editable slab: rates in percent and limits in rupees, as an owner reads them. */
interface SlabRow {
  belowRupees: string;
  ratePercent: string;
  note: string;
}

const toRows = (s: TaxSettings): SlabRow[] =>
  s.gstStatus === 'registered' && s.roomSlabs.length
    ? s.roomSlabs.map((x) => ({ belowRupees: x.belowMinor === null ? '' : String(x.belowMinor / 100), ratePercent: String(x.rateBp / 100), note: x.note ?? '' }))
    : [{ belowRupees: '', ratePercent: '', note: '' }];

const STATUS_TEXT: Record<TaxSettings['gstStatus'], string> = {
  unset: 'Not set up. Room charges cannot be posted until you choose.',
  registered: 'GST registered',
  not_registered: 'Not GST registered. Room charges carry no GST.',
};

export default function TaxesPage() {
  const { base, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['tax-settings', base], queryFn: () => api<TaxSettings>(`${base}/tax-settings`) });
  const [status, setStatus] = useState<'registered' | 'not_registered'>('registered');
  const [gstin, setGstin] = useState('');
  const [rows, setRows] = useState<SlabRow[]>([{ belowRupees: '', ratePercent: '', note: '' }]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const editable = can('tax.manage');

  useEffect(() => {
    if (!query.data) return;
    setStatus(query.data.gstStatus === 'not_registered' ? 'not_registered' : 'registered');
    setGstin(query.data.gstin ?? '');
    setRows(toRows(query.data));
  }, [query.data]);

  const save = useMutation({
    mutationFn: () => {
      let from = 0;
      const roomSlabs = rows.map((r, i) => {
        const last = i === rows.length - 1;
        const belowMinor = last ? null : Math.round(Number(r.belowRupees) * 100);
        const slab = { fromMinor: from, belowMinor, rateBp: Math.round(Number(r.ratePercent) * 100), ...(r.note.trim() ? { note: r.note.trim() } : {}) };
        from = belowMinor ?? from;
        return slab;
      });
      return api<TaxSettings>(`${base}/tax-settings`, { body: status === 'registered' ? { gstStatus: status, gstin, roomSlabs } : { gstStatus: status } });
    },
    onSuccess: () => {
      setError(null);
      setSaved(true);
      return client.invalidateQueries({ queryKey: ['tax-settings', base] });
    },
    onError: (e) => {
      setSaved(false);
      setError(errorMessage(e));
    },
  });

  const update = (i: number, patch: Partial<SlabRow>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <PageHeader title="Taxes" description="Whether this hotel charges GST, and at what rates. Changes apply from the open business date. Nights already priced keep the tax they were given." />
      {query.isPending && <Card><Loading rows={4} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && (
        <>
          <Notice tone={query.data.gstStatus === 'unset' ? 'warning' : 'info'} title={STATUS_TEXT[query.data.gstStatus]}>
            {query.data.gstStatus === 'registered' && `GSTIN ${query.data.gstin ?? 'missing'} · rates in force on ${dateLabel(query.data.businessDate)}`}
          </Notice>
          {error && <Notice tone="error">{error}</Notice>}
          {saved && !error && <Notice tone="success">Saved. New rates apply from {dateLabel(query.data.businessDate)}.</Notice>}
          <Card>
            <CardHeader title="GST registration" />
            <fieldset disabled={!editable} className="flex flex-col gap-4 p-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name="gst" checked={status === 'registered'} onChange={() => setStatus('registered')} />
                  GST registered
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name="gst" checked={status === 'not_registered'} onChange={() => setStatus('not_registered')} />
                  Not GST registered
                </label>
              </div>
              {status === 'registered' && (
                <>
                  <Field label="GSTIN" hint="15 characters, exactly as on the registration certificate." required>
                    {(p) => <Input {...p} value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} maxLength={15} autoCapitalize="characters" spellCheck={false} />}
                  </Field>
                  <div className="flex flex-col gap-2">
                    <p className="text-sm font-medium">Room tax by nightly tariff</p>
                    <p className="text-xs text-muted">
                      Each rate covers tariffs below its limit; the last has no limit. Rates are split equally into CGST and SGST. Hotel room GST in India is commonly 5% below ₹7,500 a night and 18% from ₹7,500. Confirm the rates with your accountant.
                    </p>
                    {rows.map((r, i) => {
                      const last = i === rows.length - 1;
                      const from = i === 0 ? '₹0' : `₹${rows[i - 1]?.belowRupees || '…'}`;
                      return (
                        <div key={i} className="grid grid-cols-2 gap-2 rounded-[var(--radius-control)] border border-line p-3 sm:grid-cols-[1fr_1fr_2fr_auto] sm:items-end">
                          <Field label={`From ${from}, below (₹)`}>
                            {(p) => <Input {...p} inputMode="decimal" value={last ? '' : r.belowRupees} placeholder={last ? 'No limit' : '7500'} disabled={last} onChange={(e) => update(i, { belowRupees: e.target.value })} />}
                          </Field>
                          <Field label="GST rate (%)">
                            {(p) => <Input {...p} inputMode="decimal" value={r.ratePercent} onChange={(e) => update(i, { ratePercent: e.target.value })} />}
                          </Field>
                          <Field label="Note (optional)" className="col-span-2 sm:col-span-1">
                            {(p) => <Input {...p} value={r.note} placeholder="For example: no input tax credit" onChange={(e) => update(i, { note: e.target.value })} />}
                          </Field>
                          {rows.length > 1 && (
                            <Button variant="ghost" aria-label={`Remove rate ${i + 1}`} onClick={() => setRows((all) => all.filter((_, j) => j !== i))}>
                              <Trash2 aria-hidden className="size-4" />
                            </Button>
                          )}
                        </div>
                      );
                    })}
                    {rows.length < 10 && (
                      <Button variant="ghost" className="self-start" onClick={() => setRows((all) => [...all.slice(0, -1), { belowRupees: '', ratePercent: '', note: '' }, all[all.length - 1] as SlabRow])}>
                        <Plus aria-hidden className="size-4" />
                        Add a rate
                      </Button>
                    )}
                  </div>
                </>
              )}
              {editable ? (
                <Button variant="primary" className="self-start" loading={save.isPending} onClick={() => save.mutate()}>
                  Save tax settings
                </Button>
              ) : (
                <p className="text-sm text-muted">Only the owner or the accountant can change tax settings.</p>
              )}
            </fieldset>
          </Card>
        </>
      )}
    </div>
  );
}
