'use client';

import type { CommitResult, ImportPreview, ImportRowView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { dateTime, money, parseRupees, rupeesInput } from '@/lib/format';
import { useSession } from '@/lib/session';

type Kind = 'reservations' | 'opening_balances';

const TEMPLATE: Record<Kind, { label: string; file: string; csv: string; help: string }> = {
  reservations: {
    label: 'Bookings',
    file: 'stayops-bookings-template.csv',
    csv: 'external_ref,guest_name,phone,email,room_type,rate_plan,check_in,check_out,adults,children,nightly_net,source\nOLD-1001,Asha Rao,+91 90000 00000,asha@example.com,STD,BAR,2026-12-10,2026-12-12,2,0,3000,phone\n',
    help: 'Room type and rate plan use the codes set up here. Nightly rate is before tax. Dates are YYYY-MM-DD.',
  },
  opening_balances: {
    label: 'Opening balances',
    file: 'stayops-opening-balances-template.csv',
    csv: 'external_ref,payer_name,payer_type,amount,reference\nOB-1,Acme Travel,company,12500.00,Invoice 4471\nOB-2,Ravi Das,guest,800.00,Folio 991\n',
    help: 'What guests, companies and agents owe at go-live. Payer type is guest, company or agent. Credits go in as payments after go-live.',
  },
};

const STATUS = { valid: { label: 'Ready', tone: 'success' }, imported: { label: 'Imported', tone: 'success' }, duplicate: { label: 'Already here', tone: 'neutral' }, rejected: { label: 'Rejected', tone: 'danger' } } as const;

interface Batch {
  id: string;
  kind: Kind;
  status: 'previewed' | 'committed';
  summary: { total: number; valid: number; rejected: number; duplicate: number; totalMinor: number };
  createdAt: string;
}

export default function ImportPage() {
  const { base, propertyId, property } = useSession();
  const client = useQueryClient();
  const c = property.currency;
  const [kind, setKind] = useState<Kind>('reservations');
  const [fileName, setFileName] = useState('');
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<CommitResult | null>(null);
  const [control, setControl] = useState('');
  const history = useQuery({ queryKey: ['imports', propertyId], queryFn: () => api<Batch[]>(`${base}/imports`) });
  const template = TEMPLATE[kind];

  const check = useMutation({
    mutationFn: () => api<ImportPreview>(`${base}/imports/preview`, { body: { kind, csv } }),
    onSuccess: (p) => {
      setPreview(p);
      setResult(null);
      setControl('');
      void client.invalidateQueries({ queryKey: ['imports', propertyId] });
    },
  });
  const controlMinor = parseRupees(control);
  const commit = useMutation({
    mutationFn: (batchId: string) => api<CommitResult>(`${base}/imports/${batchId}/commit`, { body: { approvedControlTotalMinor: preview?.kind === 'opening_balances' ? controlMinor : undefined } }),
    onSuccess: (r) => {
      setResult(r);
      void client.invalidateQueries();
    },
  });

  const reset = () => {
    setPreview(null);
    setResult(null);
    setCsv('');
    setFileName('');
    check.reset();
    commit.reset();
  };
  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setFileName(file?.name ?? '');
    setCsv(file ? await file.text() : '');
    setPreview(null);
    setResult(null);
  };

  const needsControl = preview?.kind === 'opening_balances';
  const canCommit = preview && preview.summary.valid > 0 && (!needsControl || controlMinor !== null);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Import" description="Bring in what the previous system knew. Files are checked first and nothing changes until you commit. Importing the same file again creates nothing new." />
      <Card>
        <CardHeader title="Choose a file" />
        <div className="flex flex-col gap-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="What is in it">{(p) => <Select {...p} value={kind} onChange={(e) => { setKind(e.target.value as Kind); reset(); }}>{(Object.keys(TEMPLATE) as Kind[]).map((k) => <option key={k} value={k}>{TEMPLATE[k].label}</option>)}</Select>}</Field>
            <Field label="CSV file" hint={fileName || undefined}>{(p) => <Input {...p} type="file" accept=".csv,text/csv" onChange={(e) => void onFile(e)} />}</Field>
          </div>
          <p className="text-sm text-muted">{template.help} <a className="font-medium text-primary underline" download={template.file} href={`data:text/csv;charset=utf-8,${encodeURIComponent(template.csv)}`}>Download a template</a></p>
          {check.isError && <Notice tone="error" title="This file could not be checked">{errorMessage(check.error)}</Notice>}
          <div><Button variant="primary" loading={check.isPending} disabled={!csv} onClick={() => check.mutate()}>Check this file</Button></div>
        </div>
      </Card>

      {preview && (
        <Card>
          <CardHeader title="What this file would do" description={`${preview.summary.total} rows checked, worth ${money(preview.summary.totalMinor, c)} before tax.`} />
          <dl className="grid grid-cols-3 gap-3 border-b border-line p-4 text-sm">
            <div><dt className="text-xs text-muted">Ready</dt><dd className="tabular font-semibold">{preview.summary.valid}</dd></div>
            <div><dt className="text-xs text-muted">Already here</dt><dd className="tabular font-semibold">{preview.summary.duplicate}</dd></div>
            <div><dt className="text-xs text-muted">Rejected</dt><dd className="tabular font-semibold">{preview.summary.rejected}</dd></div>
          </dl>
          <div className="max-h-96 overflow-auto"><RowsTable rows={preview.rows} currency={c} /></div>
          <div className="flex flex-col gap-3 border-t border-line p-4">
            {commit.isError && <Notice tone="error" title="Nothing was imported">{errorMessage(commit.error)}</Notice>}
            {result ? (
              <Notice tone={result.exceptions ? 'warning' : 'success'} title={`${result.imported} imported`}>
                {result.exceptions ? `${result.exceptions} had no room available and are waiting in Allocation exceptions.` : 'Everything in this file is now here.'}
              </Notice>
            ) : (
              <>
                {needsControl && (
                  <Field label="Approved total from the old system (₹)" required hint={`This file adds up to ${rupeesInput(preview.summary.totalMinor)}. Enter the figure someone signed off, not this one, so a mismatch is caught.`} error={control && controlMinor === null ? 'Enter an amount' : undefined}>
                    {(p) => <Input {...p} inputMode="decimal" value={control} onChange={(e) => setControl(e.target.value)} />}
                  </Field>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" loading={commit.isPending} disabled={!canCommit} onClick={() => commit.mutate(preview.batchId)}>{preview.summary.valid ? `Import ${preview.summary.valid} rows` : 'Nothing to import'}</Button>
                  {preview.summary.rejected > 0 && <span className="text-sm text-muted">Rejected rows are skipped. Fix them and import the file again.</span>}
                </div>
              </>
            )}
          </div>
        </Card>
      )}

      <Card>
        <CardHeader title="Earlier imports" />
        {history.isPending && <Loading rows={2} />}
        {history.isError && <ErrorState message={errorMessage(history.error)} onRetry={() => history.refetch()} />}
        {history.data?.length === 0 && <EmptyState title="Nothing imported yet" />}
        {history.data && history.data.length > 0 && (
          <ul className="divide-y divide-line/70">
            {history.data.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                <span><span className="font-medium">{TEMPLATE[b.kind].label}</span><span className="ml-2 text-xs text-muted">{dateTime(b.createdAt, property.timezone)}</span></span>
                <span className="flex items-center gap-2 text-xs text-muted">{b.summary.valid} ready, {b.summary.rejected} rejected<Badge tone={b.status === 'committed' ? 'success' : 'neutral'}>{b.status === 'committed' ? 'Committed' : 'Checked only'}</Badge></span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function RowsTable({ rows, currency }: { rows: ImportRowView[]; currency: string }) {
  return (
    <Table caption="Rows in this file">
      <thead><tr><Th>Row</Th><Th>Reference</Th><Th>What</Th><Th>Result</Th><Th align="right">Value</Th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.rowNumber}>
            <Td className="tabular text-muted">{r.rowNumber}</Td>
            <Td className="tabular">{r.externalRef ?? 'None'}</Td>
            <Td>{r.label}{r.note && <span className="block text-xs text-warning">{r.note}</span>}</Td>
            <Td><Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>{r.reason && <span className="mt-0.5 block text-xs text-muted">{r.reason}</span>}</Td>
            <Td align="right">{r.amountMinor ? money(r.amountMinor, currency) : ''}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
