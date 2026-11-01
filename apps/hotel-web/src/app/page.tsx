import { SearchForm } from '@/components/search-form';
import { getSite } from '@/lib/server';

export default async function HomePage() {
  const { data } = await getSite();
  if (!data) return null;
  const { content, rooms, businessDate } = data;
  return (
    <main>
      <section className="relative overflow-hidden bg-primary text-white">
        <div aria-hidden className="jali absolute inset-0 opacity-40" />
        <div className="relative mx-auto max-w-5xl px-4 pt-16 pb-28 md:pt-24 md:pb-36">
          <h1 className="serif max-w-3xl text-4xl leading-[1.1] font-normal md:text-6xl">{content.heading ?? data.hotel.name}</h1>
          {content.tagline && <p className="mt-4 max-w-xl text-lg text-white/85">{content.tagline}</p>}
        </div>
      </section>

      <section aria-label="Check availability" className="relative mx-auto -mt-16 max-w-5xl px-4">
        <div className="rounded-[var(--radius-card)] border border-line bg-surface p-4 shadow-md md:p-5">
          <SearchForm today={businessDate} />
        </div>
      </section>

      {content.about && (
        <section className="mx-auto mt-14 max-w-5xl px-4">
          <p className="serif max-w-3xl text-2xl leading-snug text-ink md:text-[28px]">{content.about}</p>
        </section>
      )}

      <section className="mx-auto mt-14 max-w-5xl px-4" aria-labelledby="rooms-heading">
        <h2 id="rooms-heading" className="serif text-3xl">Rooms</h2>
        <ul className="mt-5 grid gap-4 md:grid-cols-2">
          {rooms.map((room) => (
            <li key={room.name} className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
              <h3 className="serif text-xl">{room.name}</h3>
              <p className="mt-1 text-sm text-muted">{room.description}</p>
              <p className="mt-3 text-xs font-medium text-muted">Sleeps up to {room.maxOccupancy}</p>
            </li>
          ))}
        </ul>
      </section>

      {!!content.amenities?.length && (
        <section className="mx-auto mt-14 max-w-5xl px-4" aria-labelledby="amenities-heading">
          <h2 id="amenities-heading" className="serif text-3xl">At the hotel</h2>
          <ul className="mt-4 flex flex-wrap gap-2">
            {content.amenities.map((a) => <li key={a} className="rounded-full border border-line bg-surface px-3 py-1.5 text-sm">{a}</li>)}
          </ul>
        </section>
      )}

      {content.policies && (
        <section className="mx-auto mt-14 max-w-5xl px-4" aria-labelledby="policies-heading">
          <h2 id="policies-heading" className="serif text-3xl">Policies</h2>
          <p className="mt-3 max-w-2xl text-sm text-muted">{content.policies}</p>
        </section>
      )}
    </main>
  );
}
