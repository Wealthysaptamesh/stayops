import type { Metadata } from 'next';
import { formatMoney } from '@stayops/domain';
import Link from 'next/link';
import { GuestForm } from '@/components/guest-form';
import { PayAtHotel } from '@/components/pay-at-hotel';
import { canPayOnline, type OnlinePayment } from '@/lib/booking-mode';
import { publicGet, siteBase } from '@/lib/server';
import { sitePath } from '@/lib/site-route';

export const metadata: Metadata = { title: 'Your details' };

interface Quote {
  id: string;
  name: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  totalMinor: number;
  netMinor: number;
  taxMinor: number;
  currency: string;
  expiresAt: string;
  expired: boolean;
  nights: Array<{ date: string; netMinor: number; taxMinor: number; grossMinor: number }>;
}

const display = (date: string) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

export default async function BookPage({ params }: { params: Promise<{ quoteId: string }> }) {
  const { quoteId } = await params;
  const { data: quote, error } = await publicGet<Quote>(`/quotes/${quoteId}`);
  const { data: site } = await publicGet<{ hotel: { name: string }; content: { phone?: string; email?: string }; onlinePayment?: OnlinePayment }>('/site');
  const payOnline = canPayOnline(site?.onlinePayment, process.env.NODE_ENV === 'production');
  const base = await siteBase();
  if (!quote) {
    return (
      <main className="mx-auto max-w-lg px-4 py-16 text-center">
        <h1 className="serif text-2xl">This price is no longer available</h1>
        <p className="mt-2 text-sm text-muted">{error}</p>
        <Link href={sitePath(base, '/')} className="mt-4 inline-block text-sm font-medium text-primary underline">Search again</Link>
      </main>
    );
  }
  return (
    <main className="mx-auto grid max-w-5xl gap-6 px-4 py-8 md:grid-cols-[1fr_22rem]">
      <section aria-labelledby="details-heading">
        <h1 id="details-heading" className="serif text-3xl">Your details</h1>
        {quote.expired ? (
          <div className="mt-4 rounded-[var(--radius-card)] border border-line bg-surface p-5">
            <p className="font-medium">This price has expired.</p>
            <p className="mt-1 text-sm text-muted">Prices are held for a short time. Search again for the current price.</p>
            <Link href={sitePath(base, `/search?checkIn=${quote.checkIn}&checkOut=${quote.checkOut}&adults=${quote.adults}&children=${quote.children}`)} className="mt-3 inline-block text-sm font-medium text-primary underline">Search again</Link>
          </div>
        ) : (
          payOnline ? (
            <GuestForm quoteId={quote.id} />
          ) : (
            <PayAtHotel
              phone={site?.content.phone ?? ''}
              email={site?.content.email ?? ''}
              stay={{ hotelName: site?.hotel.name ?? 'the hotel', roomName: quote.name, checkIn: quote.checkIn, checkOut: quote.checkOut, adults: quote.adults, children: quote.children }}
            />
          )
        )}
      </section>
      <aside aria-label="Booking summary" className="rounded-[var(--radius-card)] border border-line bg-surface p-5 md:sticky md:top-6 md:self-start">
        <h2 className="serif text-xl">{quote.name}</h2>
        <dl className="mt-3 flex flex-col gap-1.5 text-sm">
          <div className="flex justify-between gap-3"><dt className="text-muted">Check-in</dt><dd>{display(quote.checkIn)}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-muted">Check-out</dt><dd>{display(quote.checkOut)}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-muted">Guests</dt><dd>{quote.adults + quote.children}</dd></div>
        </dl>
        <h3 className="mt-4 text-[13px] font-semibold">Price</h3>
        <ul className="tabular mt-1 flex flex-col gap-1 border-t border-line pt-2 text-sm">
          {quote.nights.map((n) => (
            <li key={n.date} className="flex justify-between gap-3"><span className="text-muted">{display(n.date)}</span><span>{formatMoney(n.netMinor, quote.currency)}</span></li>
          ))}
          <li className="flex justify-between gap-3"><span className="text-muted">Taxes</span><span>{formatMoney(quote.taxMinor, quote.currency)}</span></li>
          <li className="mt-1 flex justify-between gap-3 border-t border-line pt-2 text-base font-semibold"><span>Total</span><span>{formatMoney(quote.totalMinor, quote.currency)}</span></li>
        </ul>
      </aside>
    </main>
  );
}
