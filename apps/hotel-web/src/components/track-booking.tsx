'use client';

import { useEffect } from 'react';
import { track } from '@/lib/client';

export function TrackBooking({ reference }: { reference: string }) {
  useEffect(() => track('booking', reference), [reference]);
  return null;
}
