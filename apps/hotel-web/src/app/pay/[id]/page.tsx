'use client';

import { formatMoney } from '@stayops/domain';
import { Badge, Button, Notice } from '@stayops/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { useSitePath } from '@/components/site-context';
import { publicApi } from '@/lib/client';

interface Status {
  state: 'awaiting_payment' | 'confirmed' | 'cancelled' | 'failed' | 'paid_unallocated';
  reservationCode: string | null;
  amountMinor: number;
  currency: string;
  holdExpiresAt: string | null;
}

/** Stands in for a hosted payment page. A real gateway would be a redirect; card details never touch this site. */
export default function PayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const to = useSitePath();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'captured' | 'failed' | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    publicApi<Status>(`/bookings/${id}`).then(setStatus, (e: Error) => setError(e.message));
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [id]);

  async function pay(outcome: 'captured' | 'failed') {
    setPending(outcome);
    setError(null);
    try {
      await publicApi('/simulator/pay', { paymentIntentId: id, outcome });
      router.push(to(`/confirmation/${id}`));
    } catch (e) {
      setError((e as Error).message);
      setPending(null);
    }
  }

  const remaining = status?.holdExpiresAt ? Math.max(0, Math.floor((new Date(status.holdExpiresAt).getTime() - now) / 1000)) : null;
  const expired = remaining === 0;
  const clock = remaining !== null ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` : '';

  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <div className="rounded-[var(--radius-card)] border border-line bg-surface p-6">
        <div className="flex items-center justify-between gap-2">
          <h1 className="serif text-2xl">Payment</h1>
          <Badge tone="brass">Simulated gateway</Badge>
        </div>
        {error && <Notice tone="error" className="mt-3">{error}</Notice>}
        {!status && !error && <p role="status" className="mt-4 text-sm text-muted">Loading…</p>}
        {status && status.state !== 'awaiting_payment' && (
          <p className="mt-4 text-sm">This booking has moved on. <Link className="font-medium text-primary underline" href={to(`/confirmation/${id}`)}>See its status</Link></p>
        )}
        {status?.state === 'awaiting_payment' && (
          <>
            <p className="tabular mt-4 text-3xl font-semibold">{formatMoney(status.amountMinor, status.currency)}</p>
            <p className="mt-1 text-sm text-muted" aria-live="off">
              {expired ? 'Your room hold has ended. If you still pay, we will try to secure the room again and refund you if we cannot.' : `Your room is held for ${clock}.`}
            </p>
            <Notice tone="info" className="mt-4">This is a stand-in for a real payment page. No money moves and no card details are asked for.</Notice>
            <div className="mt-4 flex flex-col gap-2">
              <Button size="lg" variant="primary" loading={pending === 'captured'} disabled={pending !== null} onClick={() => pay('captured')}>Simulate successful payment</Button>
              <Button size="md" loading={pending === 'failed'} disabled={pending !== null} onClick={() => pay('failed')}>Simulate failed payment</Button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
