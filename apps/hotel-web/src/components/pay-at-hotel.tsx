import { mailtoHref, telHref, type ReserveRequest } from '@/lib/booking-mode';

/**
 * Shown instead of the payment step when this site takes no online payment. The guest reserves by contacting the hotel
 * and pays on arrival. Nothing here suggests a card will be charged.
 */
export function PayAtHotel({ phone, email, stay }: { phone: string; email: string; stay: ReserveRequest }) {
  const link = 'inline-flex h-11 items-center justify-center rounded-[var(--radius-control)] px-5 text-sm font-medium';
  return (
    <div className="mt-4 flex flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-5">
      <p className="font-medium">Reserve now, pay at the hotel</p>
      <p className="text-sm text-muted">Online payment is not available on this site. Contact the hotel to reserve this stay. You pay when you arrive, and nothing is charged now.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        {phone && (
          <a href={telHref(phone)} className={`${link} bg-primary text-white`}>
            Call {phone}
          </a>
        )}
        {email && (
          <a href={mailtoHref(email, stay)} className={`${link} border border-line-strong bg-surface`}>
            Email a reservation request
          </a>
        )}
      </div>
      {!phone && !email && <p className="text-sm font-medium">Please contact the hotel directly to reserve.</p>}
    </div>
  );
}
