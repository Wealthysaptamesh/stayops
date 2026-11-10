'use client';

import { Button, Field, Input, Notice } from '@stayops/ui';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { useSitePath } from '@/components/site-context';
import { publicApi, PublicError, track } from '@/lib/client';

export function GuestForm({ quoteId }: { quoteId: string }) {
  const router = useRouter();
  const to = useSitePath();
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<PublicError | null>(null);

  useEffect(() => track('checkout'), []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const booking = await publicApi<{ paymentIntentId: string }>('/bookings', { quoteId, guest: { fullName, phone, email } });
      router.push(to(`/pay/${booking.paymentIntentId}`));
    } catch (err) {
      setError(err instanceof PublicError ? err : new PublicError(0, 'error', 'Something went wrong. Please try again.'));
      setPending(false);
    }
  }

  const field = (path: string) => error?.fields.find((f) => f.path === path)?.message;
  const taken = error?.code === 'inventory_conflict';
  const expired = error?.code === 'quote_expired';

  return (
    <form className="mt-4 flex flex-col gap-4 rounded-[var(--radius-card)] border border-line bg-surface p-5" onSubmit={submit}>
      {error && !error.fields.length && (
        <Notice tone="error" title={taken ? 'That room was just taken' : expired ? 'This price has expired' : 'We could not continue'}>
          {taken ? 'Another guest booked it first. You have not been charged. Please search again.' : error.message}
        </Notice>
      )}
      <Field label="Full name" required error={field('guest.fullName')}>
        {(p) => <Input {...p} autoComplete="name" value={fullName} onChange={(e) => setFullName(e.target.value)} />}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Mobile number" required error={field('guest.phone')}>
          {(p) => <Input {...p} type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />}
        </Field>
        <Field label="Email" required error={field('guest.email')}>
          {(p) => <Input {...p} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
      </div>
      <p className="text-xs text-muted">Your details are used only for this booking. Continuing holds the room for a few minutes while you pay.</p>
      <Button type="submit" size="lg" variant="primary" loading={pending}>
        Continue to payment
      </Button>
    </form>
  );
}
