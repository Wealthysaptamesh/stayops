'use client';

import type { ConnectionHealth, PublicationView } from '@stayops/services';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Loading, Notice, PageHeader, SimulatedBadge, Table, Td, Th } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { channelNotices } from '@/lib/channel-notices';
import { dateTime } from '@/lib/format';
import { useSession } from '@/lib/session';

const CONNECTION: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' }> = {
  disconnected: { label: 'Disconnected', tone: 'neutral' },
  authorizing: { label: 'Authorizing', tone: 'info' },
  mapping_required: { label: 'Mapping required', tone: 'warning' },
  validating: { label: 'Validating', tone: 'info' },
  live: { label: 'Live', tone: 'success' },
  degraded: { label: 'Degraded', tone: 'warning' },
  paused: { label: 'Paused', tone: 'neutral' },
};

/** "Accepted by provider" and "confirmed applied" are different facts, so they are never both shown as success. */
const PUBLICATION: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  accepted: { label: 'Accepted by provider', tone: 'info' },
  confirmed: { label: 'Confirmed applied', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  unknown: { label: 'Not confirmed', tone: 'warning' },
};

export default function ChannelsPage() {
  const { base, propertyId, property, can } = useSession();
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['channels', base, 'detail'], queryFn: () => api<{ connections: ConnectionHealth[]; publications: PublicationView[] }>(`${base}/channels`), refetchInterval: 5_000 });
  const act = useMutation({
    mutationFn: (path: string) => api(`${base}${path}`, { method: 'POST' }),
    onSuccess: () => client.invalidateQueries(),
    onError: (e) => setError(errorMessage(e)),
  });
  void propertyId;
  // Decided from the connections themselves: a live real connection, such as Aiosell, gets no warning.
  const notices = query.data ? channelNotices(query.data.connections) : null;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Channels" description="Where availability and prices are published. Problems stay visible until they are fixed." />
      {notices && notices.noLiveChannel && (
        <Notice tone="warning" title="No live channel is connected">
          Nothing below publishes to a real OTA right now.
        </Notice>
      )}
      {notices && notices.simulators.length > 0 && (
        <Notice tone="info" title={`${notices.simulators.join(', ')}: simulator`}>
          A simulator is for testing partial failures and retries. It reaches no real OTA, and passing against it is not certification with any provider.
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {query.isPending && <Card><Loading rows={5} /></Card>}
      {query.isError && <ErrorState message={errorMessage(query.error)} onRetry={() => query.refetch()} />}
      {query.data && (
        <>
          <Card>
            <CardHeader title="Connections" />
            {query.data.connections.length === 0 ? (
              <EmptyState title="No connections yet" />
            ) : (
              <ul className="divide-y divide-line/70">
                {query.data.connections.map((conn) => {
                  const s = CONNECTION[conn.state] ?? { label: conn.state, tone: 'neutral' as const };
                  return (
                    <li key={conn.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                          {conn.displayName}
                          <Badge tone={s.tone}>{s.label}</Badge>
                          {conn.simulated && <SimulatedBadge />}
                        </p>
                        <p className="mt-0.5 text-xs text-muted">
                          Last successful update: {conn.lastSuccessAt ? dateTime(conn.lastSuccessAt, property.timezone) : 'never'}
                          {conn.queued > 0 && ` · ${conn.queued} queued`}
                          {conn.failed > 0 && ` · ${conn.failed} failed`}
                          {conn.unknown > 0 && ` · ${conn.unknown} not confirmed`}
                        </p>
                        {conn.lastError && <p className="mt-0.5 text-xs font-medium text-danger">{conn.lastError}</p>}
                      </div>
                      {can('distribution.manage') && (
                        <div className="flex gap-1.5">
                          {conn.state === 'paused' ? (
                            <Button size="sm" onClick={() => act.mutate(`/channels/${conn.id}/activate`)}>Resume</Button>
                          ) : (
                            <Button size="sm" onClick={() => act.mutate(`/channels/${conn.id}/pause`)}>Pause</Button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
          <Card>
            <CardHeader title="Recent updates" description="Newest first. A retry always sends the latest prices and availability, never an old copy." />
            {query.data.publications.length === 0 ? (
              <EmptyState title="Nothing published yet" />
            ) : (
              <Table caption="Channel updates">
                <thead><tr><Th>What</Th><Th>Dates</Th><Th>Status</Th><Th align="right">Tries</Th><Th>When</Th><Th /></tr></thead>
                <tbody>
                  {query.data.publications.map((p) => {
                    const s = PUBLICATION[p.state] ?? { label: p.state, tone: 'neutral' as const };
                    const payload = p.payload as { from?: string; to?: string };
                    return (
                      <tr key={p.id}>
                        <Td className="capitalize">{p.kind}</Td>
                        <Td className="whitespace-nowrap">{payload.from} to {payload.to}</Td>
                        <Td>
                          <Badge tone={s.tone}>{s.label}</Badge>
                          {p.lastError && <span className="block text-xs text-muted">{p.lastError}</span>}
                        </Td>
                        <Td align="right">{p.attempts}</Td>
                        <Td className="whitespace-nowrap text-muted">{dateTime(p.updatedAt, property.timezone)}</Td>
                        <Td align="right">{(p.state === 'failed' || p.state === 'unknown') && can('distribution.manage') && <Button size="sm" onClick={() => act.mutate(`/publications/${p.id}/retry`)}>Retry</Button>}</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
