'use client';

import type { ReactNode } from 'react';
import { SessionProvider } from '@/lib/session';

export default function StaffLayout({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}
