'use client';

import { Button } from '@stayops/ui';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useSitePath } from '@/components/site-context';
import { publicApi, track } from '@/lib/client';

export function SelectRoomButton({ offer, checkIn, checkOut, adults, childCount }: { offer: { productId: string; ratePlanId: string; name: string }; checkIn: string; checkOut: string; adults: number; childCount: number }) {
  const router = useRouter();
  const to = useSitePath();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => track('results'), []);

  async function select() {
    setPending(true);
    setError(null);
    try {
      const quote = await publicApi<{ id: string }>('/quotes', { productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn, checkOut, adults, children: childCount });
      router.push(to(`/book/${quote.id}`));
    } catch (e) {
      setError((e as Error).message);
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-1 md:items-end">
      <Button variant="primary" loading={pending} onClick={select} aria-label={`Select room: ${offer.name}`}>
        Select room
      </Button>
      {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
    </div>
  );
}
