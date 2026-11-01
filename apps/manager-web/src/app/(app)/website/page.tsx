'use client';

import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, Loading, Notice, PageHeader, SimulatedBadge, Textarea } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, errorMessage, fieldError } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface SiteContent {
  heading: string;
  tagline: string;
  about: string;
  address: string;
  phone: string;
  email: string;
  policies: string;
  amenities: string[];
  primaryColor: string;
}

interface SiteData {
  site: { id: string; slug: string; status: string; publishedVersion: number | null; merchantRef: string };
  versions: Array<{ id: string; version: number; content: Partial<SiteContent>; createdAt: string }>;
  domains: Array<{ id: string; host: string; verifiedAt: string | null }>;
}

const EMPTY: SiteContent = { heading: '', tagline: '', about: '', address: '', phone: '', email: '', policies: '', amenities: [], primaryColor: '#174D40' };

export default function WebsitePage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['website', propertyId], queryFn: () => api<SiteData | null>(`${base}/website`) });
  const [form, setForm] = useState<SiteContent>(EMPTY);
  const [amenities, setAmenities] = useState('');
  const latest = query.data?.versions[0];

  useEffect(() => {
    if (!latest) return;
    const next = { ...EMPTY, ...latest.content };
    setForm(next);
    setAmenities((next.amenities ?? []).join(', '));
  }, [latest]);

  const save = useMutation({
    mutationFn: () => api<{ version: number }>(`${base}/website/${query.data?.site.id}/versions`, { body: { ...form, amenities: amenities.split(',').map((a) => a.trim()).filter(Boolean) } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['website', propertyId] }),
  });
  const publish = useMutation({
    mutationFn: (version: number) => api(`${base}/website/${query.data?.site.id}/publish`, { body: { version } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['website', propertyId] }),
  });
  const set = <K extends keyof SiteContent>(key: K, value: SiteContent[K]) => setForm((f) => ({ ...f, [key]: value }));

  if (query.isPending) return <Card><Loading rows={8} /></Card>;
  if (query.isError) return <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />;
  if (!query.data) return <Card><EmptyState title="No website yet">This hotel does not have a website set up.</EmptyState></Card>;
  const { site, versions, domains } = query.data;
  const liveHost = domains.find((d) => d.verifiedAt)?.host;
  const editable = can('website.manage');

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader
        title="Website"
        description="This hotel's direct-booking site. It uses the same rooms and prices as the front desk."
        action={liveHost && <a href={`http://${liveHost}`} target="_blank" rel="noreferrer" className="inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] border border-line-strong bg-surface px-4 text-sm font-medium hover:bg-subtle">Open site <ExternalLink aria-hidden className="size-4" /></a>}
      />
      <Notice tone="warning" title="Staging site with simulated payments">
        No real guest is charged. Merchant onboarding and custom-domain activation need separate approval before this can take live bookings.
      </Notice>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Content" description={`Editing a new draft based on version ${latest?.version}.`} />
          <form className="flex flex-col gap-3 p-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            {save.isError && <Notice tone="error" title="Not saved. Your edits are still here.">{errorMessage(save.error)}</Notice>}
            {save.isSuccess && <Notice tone="success">Saved as version {save.data.version}. Publish it to make it live.</Notice>}
            <Field label="Hotel name" error={fieldError(save.error, 'heading')}>{(p) => <Input {...p} disabled={!editable} value={form.heading} onChange={(e) => set('heading', e.target.value)} />}</Field>
            <Field label="Tagline">{(p) => <Input {...p} disabled={!editable} value={form.tagline} onChange={(e) => set('tagline', e.target.value)} />}</Field>
            <Field label="About">{(p) => <Textarea {...p} disabled={!editable} rows={4} value={form.about} onChange={(e) => set('about', e.target.value)} />}</Field>
            <Field label="Amenities" hint="Separate with commas.">{(p) => <Input {...p} disabled={!editable} value={amenities} onChange={(e) => setAmenities(e.target.value)} />}</Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Phone">{(p) => <Input {...p} disabled={!editable} value={form.phone} onChange={(e) => set('phone', e.target.value)} />}</Field>
              <Field label="Email">{(p) => <Input {...p} disabled={!editable} value={form.email} onChange={(e) => set('email', e.target.value)} />}</Field>
            </div>
            <Field label="Address">{(p) => <Input {...p} disabled={!editable} value={form.address} onChange={(e) => set('address', e.target.value)} />}</Field>
            <Field label="Policies">{(p) => <Textarea {...p} disabled={!editable} rows={3} value={form.policies} onChange={(e) => set('policies', e.target.value)} />}</Field>
            <Field label="Brand color" error={fieldError(save.error, 'primaryColor')} className="w-40">{(p) => <Input {...p} disabled={!editable} type="color" className="p-1" value={form.primaryColor} onChange={(e) => set('primaryColor', e.target.value)} />}</Field>
            {editable && <div><Button type="submit" variant="primary" loading={save.isPending}>Save new version</Button></div>}
          </form>
        </Card>
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader title="Versions" description="Publishing or rolling back points the site at a saved version." />
            {publish.isError && <Notice tone="error" className="m-3">{errorMessage(publish.error)}</Notice>}
            <ul className="divide-y divide-line/70">
              {versions.map((v) => {
                const live = site.publishedVersion === v.version;
                return (
                  <li key={v.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                    <span>
                      <span className="tabular font-medium">Version {v.version}</span>
                      <span className="block text-xs text-muted">{dateTime(v.createdAt, property.timezone)}</span>
                    </span>
                    {live ? <Badge tone="success">Live</Badge> : editable && <Button size="sm" loading={publish.isPending && publish.variables === v.version} onClick={() => publish.mutate(v.version)}>{(site.publishedVersion ?? 0) > v.version ? 'Roll back' : 'Publish'}</Button>}
                  </li>
                );
              })}
            </ul>
          </Card>
          <Card>
            <CardHeader title="Domains" />
            <ul className="divide-y divide-line/70">
              {domains.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                  <span className="break-all">{d.host}</span>
                  <Badge tone={d.verifiedAt ? 'success' : 'warning'}>{d.verifiedAt ? 'Verified' : 'Not verified'}</Badge>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title="Payments" action={<SimulatedBadge />} />
            <p className="p-4 text-sm text-muted">Merchant reference {site.merchantRef}. Guest money always goes to the hotel's own merchant account, never through StayOps.</p>
          </Card>
        </div>
      </div>
    </div>
  );
}
