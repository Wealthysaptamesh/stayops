'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { sitePath } from '@/lib/site-route';

/** The hotel's path prefix ('' on its own domain, '/<hotel>' on a shared booking host), set once by the layout. */
const SiteBase = createContext('');

export function SiteBaseProvider({ base, children }: { base: string; children: ReactNode }) {
  return <SiteBase.Provider value={base}>{children}</SiteBase.Provider>;
}

/** Turns a path into a link inside this hotel's site. */
export function useSitePath(): (path: string) => string {
  const base = useContext(SiteBase);
  return (path) => sitePath(base, path);
}
