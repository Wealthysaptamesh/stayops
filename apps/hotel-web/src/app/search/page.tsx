import type { Metadata } from 'next';
import { isLocalDate } from '@stayops/contracts';
import { formatMoney } from '@stayops/domain';
import Link from 'next/link';
import { SearchForm } from '@/components/search-form';
import { SelectRoomButton } from '@/components/select-room';
import { getSite, publicGet, siteBase } from '@/lib/server';
import { sitePath } from '@/lib/site-route';

export const metadata: Metadata = { title: 'Available rooms' };

interface Offer {
  productId: string;
  ratePlanId: string;
  name: string;
  description: string;
  maxOccupancy: number;
  available: number;
  nights: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
}

/** A shared or hand-edited link can say anything. What the form can offer is what gets searched. */
const guestCount = (value: string | undefined, min: number, max: number, fallback: number) => {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const params = await searchParams;
  const { data: site } = await getSite();
  const base = await siteBase();
  if (!site) return null;
  const checkIn = params.checkIn && isLocalDate(params.checkIn) ? params.checkIn : undefined;
  const checkOut = params.checkOut && isLocalDate(params.checkOut) ? params.checkOut : undefined;
  const badDates = Boolean(params.checkIn || params.checkOut) && !(checkIn && checkOut);
  const adults = guestCount(params.adults, 1, 6, 2);
  const children = guestCount(params.children, 0, 4, 0);
  const result = checkIn && checkOut ? await publicGet<{ offers: Offer[]; currency: string }>(`/search?checkIn=${checkIn}&checkOut=${checkOut}&adults=${adults}&children=${children}`) : null;
  const offers = result?.data?.offers ?? [];
  const currency = result?.data?.currency ?? site.hotel.currency;

  return (
    <main className="mx-auto max-w-5xl px-4 py-8">
      <div className="rounded-[var(--radius-card)] border border-line bg-surface p-4">
        <SearchForm today={site.businessDate} checkIn={checkIn} checkOut={checkOut} adults={adults} childCount={children} />
      </div>
      <h1 className="serif mt-8 text-3xl">Available rooms</h1>
      {badDates && <p role="alert" className="mt-3 rounded-[var(--radius-control)] border border-danger/40 bg-danger-tint px-3 py-2 text-sm text-danger">Those dates are not valid. Please choose your dates again.</p>}
      {result?.error && <p role="alert" className="mt-3 rounded-[var(--radius-control)] border border-danger/40 bg-danger-tint px-3 py-2 text-sm text-danger">{result.error}</p>}
      {result && !result.error && offers.length === 0 && (
        <div className="mt-4 rounded-[var(--radius-card)] border border-line bg-surface p-6">
          <p className="font-medium">No rooms are available for these dates and guests.</p>
          <p className="mt-1 text-sm text-muted">Try different dates{site.content.phone ? `, or call the hotel on ${site.content.phone}` : ''}.</p>
          <Link href={sitePath(base, '/')} className="mt-3 inline-block text-sm font-medium text-primary underline">Back to the hotel</Link>
        </div>
      )}
      <ul className="mt-4 flex flex-col gap-3">
        {offers.map((offer) => (
          <li key={offer.productId} className="flex flex-col gap-4 rounded-[var(--radius-card)] border border-line bg-surface p-5 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0">
              <h2 className="serif text-xl">{offer.name}</h2>
              <p className="mt-1 max-w-xl text-sm text-muted">{offer.description}</p>
              <p className="mt-2 text-xs font-medium text-muted">
                Sleeps up to {offer.maxOccupancy}
                {offer.available <= 2 && <span className="text-warning"> · {offer.available === 1 ? 'Last room' : `${offer.available} rooms left`}</span>}
              </p>
            </div>
            <div className="flex shrink-0 flex-col gap-2 md:items-end md:text-right">
              <div>
                <p className="tabular text-xl font-semibold">{formatMoney(offer.totalMinor, currency)}</p>
                <p className="tabular text-xs text-muted">
                  {offer.nights} night{offer.nights === 1 ? '' : 's'}: {formatMoney(offer.netMinor, currency)} + {formatMoney(offer.taxMinor, currency)} tax
                </p>
              </div>
              <SelectRoomButton offer={offer} checkIn={checkIn as string} checkOut={checkOut as string} adults={adults} childCount={children} />
            </div>
          </li>
        ))}
      </ul>
    </main>
  );
}
