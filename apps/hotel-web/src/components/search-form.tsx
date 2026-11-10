'use client';

import { addDays } from '@stayops/domain';
import { Button, Field, Input, Select } from '@stayops/ui';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useSitePath } from '@/components/site-context';
import { track } from '@/lib/client';

export function SearchForm({ today, checkIn: initialIn, checkOut: initialOut, adults: initialAdults, childCount: initialChildren }: { today: string; checkIn?: string; checkOut?: string; adults?: number; childCount?: number }) {
  const router = useRouter();
  const to = useSitePath();
  const [checkIn, setCheckIn] = useState(initialIn ?? addDays(today, 7));
  const [checkOut, setCheckOut] = useState(initialOut ?? addDays(today, 9));
  const [adults, setAdults] = useState(initialAdults ?? 2);
  const [children, setChildren] = useState(initialChildren ?? 0);
  const [pending, setPending] = useState(false);
  const invalid = checkOut <= checkIn;

  return (
    <form
      className="grid grid-cols-2 items-end gap-3 md:grid-cols-[1fr_1fr_auto_auto_auto]"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalid) return;
        setPending(true);
        track('search');
        router.push(to(`/search?checkIn=${checkIn}&checkOut=${checkOut}&adults=${adults}&children=${children}`));
      }}
    >
      <Field label="Check-in" required>
        {(p) => (
          <Input
            {...p}
            type="date"
            min={today}
            value={checkIn}
            onChange={(e) => {
              const value = e.target.value;
              setCheckIn(value);
              if (value && checkOut <= value) setCheckOut(addDays(value, 1));
            }}
          />
        )}
      </Field>
      <Field label="Check-out" required error={invalid ? 'Must be after check-in' : undefined}>
        {(p) => <Input {...p} type="date" min={checkIn ? addDays(checkIn, 1) : today} value={checkOut} onChange={(e) => setCheckOut(e.target.value)} />}
      </Field>
      <Field label="Adults">
        {(p) => (
          <Select {...p} className="md:w-20" value={adults} onChange={(e) => setAdults(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6].map((n) => <option key={n}>{n}</option>)}
          </Select>
        )}
      </Field>
      <Field label="Children">
        {(p) => (
          <Select {...p} className="md:w-20" value={children} onChange={(e) => setChildren(Number(e.target.value))}>
            {[0, 1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}
          </Select>
        )}
      </Field>
      <Button type="submit" variant="primary" className="col-span-2 md:col-span-1" disabled={invalid} loading={pending}>
        Check availability
      </Button>
    </form>
  );
}
