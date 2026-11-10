import type { Metadata } from 'next';
import { formatMoney } from '@stayops/domain';
import Link from 'next/link';
import { TrackBooking } from '@/components/track-booking';
import { getSite, publicGet, siteBase } from '@/lib/server';
import { sitePath } from '@/lib/site-route';

export const metadata: Metadata = { title: 'Booking status' };

interface Status {
  state: 'awaiting_payment' | 'confirmed' | 'cancelled' | 'failed' | 'paid_unallocated';
  reservationCode: string | null;
  amountMinor: number;
  currency: string;
}

/** Reads server state. Reaching this URL cannot confirm anything. */
export default async function ConfirmationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { data: status, error } = await publicGet<Status>(`/bookings/${id}`);
  const { data: site } = await getSite();
  const base = await siteBase();
  const contact = site?.content.phone ? ` on ${site.content.phone}` : '';

  return (
    <main className="mx-auto max-w-lg px-4 py-12">
      <div className="rounded-[var(--radius-card)] border border-line bg-surface p-6">
        {!status && (
          <>
            <h1 className="serif text-2xl">We could not find this booking</h1>
            <p className="mt-2 text-sm text-muted">{error}</p>
          </>
        )}
        {status?.state === 'confirmed' && (
          <>
            <h1 className="serif text-3xl">Your stay is confirmed</h1>
            <p className="mt-3 text-sm text-muted">Booking reference</p>
            <p className="tabular text-2xl font-semibold tracking-wide">{status.reservationCode}</p>
            <p className="tabular mt-3 text-sm">{formatMoney(status.amountMinor, status.currency)} paid</p>
            {site?.paymentsSimulated && <p className="mt-4 rounded-[var(--radius-control)] bg-brass-tint p-3 text-xs text-brass-ink">Demonstration only. This is a synthetic hotel, so no stay will be provided.</p>}
            <TrackBooking reference={status.reservationCode as string} />
          </>
        )}
        {status?.state === 'cancelled' && (
          <>
            <h1 className="serif text-3xl">This booking was cancelled</h1>
            <p className="mt-3 text-sm text-muted">Booking reference</p>
            <p className="tabular text-2xl font-semibold tracking-wide">{status.reservationCode}</p>
            <p className="mt-3 text-sm"><strong>You are not booked for this stay.</strong> Please contact the hotel{contact} about your payment of <span className="tabular">{formatMoney(status.amountMinor, status.currency)}</span>.</p>
          </>
        )}
        {status?.state === 'awaiting_payment' && (
          <>
            <h1 className="serif text-2xl">Payment not received yet</h1>
            <p className="mt-2 text-sm text-muted">Your booking is not confirmed until the payment is verified.</p>
            <Link className="mt-3 inline-block text-sm font-medium text-primary underline" href={sitePath(base, `/pay/${id}`)}>Return to payment</Link>
          </>
        )}
        {status?.state === 'failed' && (
          <>
            <h1 className="serif text-2xl">The payment did not go through</h1>
            <p className="mt-2 text-sm text-muted">You have not been charged and the room has been released.</p>
            <Link className="mt-3 inline-block text-sm font-medium text-primary underline" href={sitePath(base, '/')}>Search again</Link>
          </>
        )}
        {status?.state === 'paid_unallocated' && (
          <>
            <h1 className="serif text-2xl">We received your payment, but the room is gone</h1>
            <p className="mt-2 text-sm">
              Your hold ended before the payment arrived and the last room was taken. <strong>You are not booked.</strong> The hotel has been alerted and your refund of <span className="tabular">{formatMoney(status.amountMinor, status.currency)}</span> has been started.
            </p>
            <p className="mt-2 text-sm text-muted">The hotel can help find another option{contact}.</p>
          </>
        )}
      </div>
    </main>
  );
}
