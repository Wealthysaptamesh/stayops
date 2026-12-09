'use client';

import type { Permission, Role } from '@stayops/domain';
import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { signInPath, signInRedirectAllowed } from './sign-in-path';

export interface SessionProperty {
  propertyId: string;
  propertyName: string;
  role: Role;
  timezone: string;
  currency: string;
  businessDate: string;
  /** Days the open business date trails the hotel's own date. Above zero, a day close was missed. */
  daysBehind: number;
  permissions: Permission[];
}

interface SessionData {
  userId: string;
  displayName: string | null;
  tenant: { id: string; name: string; status: string } | null;
  identityProvider: string;
  properties: SessionProperty[];
}

interface SessionContextValue {
  session: SessionData;
  property: SessionProperty;
  propertyId: string;
  base: string;
  can: (permission: Permission) => boolean;
  setPropertyId: (id: string) => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

const STORAGE_KEY = 'stayops:property';

function readStored(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function homeFor(property: SessionProperty): string {
  if (property.permissions.includes('reservation.read')) return '/today';
  if (property.permissions.includes('pricing.read')) return '/revenue';
  if (property.permissions.includes('ledger.read')) return '/finance/balances';
  if (property.permissions.includes('housekeeping.transition') || property.permissions.includes('attendance.self')) return '/staff';
  return '/today';
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const query = useQuery({ queryKey: ['session'], queryFn: () => api<SessionData>('/auth/session'), refetchInterval: 30_000 });
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => setSelected(readStored()), []);

  const setPropertyId = useCallback((id: string) => {
    setSelected(id);
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch {
      // The choice simply does not persist across reloads.
    }
  }, []);

  const value = useMemo<SessionContextValue | null>(() => {
    if (!query.data?.properties.length) return null;
    const property = query.data.properties.find((p) => p.propertyId === selected) ?? (query.data.properties[0] as SessionProperty);
    return {
      session: query.data,
      property,
      propertyId: property.propertyId,
      base: `/properties/${property.propertyId}`,
      can: (permission) => property.permissions.includes(permission),
      setPropertyId,
    };
  }, [query.data, selected, setPropertyId]);

  // No session, or one that has ended: the only useful next step is signing in. Replace, so Back does not return here.
  const signedOut = !query.data && query.error instanceof ApiError && query.error.status === 401;
  useEffect(() => {
    if (signedOut && signInRedirectAllowed()) window.location.replace(signInPath(window.location));
  }, [signedOut]);

  if (query.isPending || signedOut) {
    return (
      <div role="status" className="flex min-h-dvh items-center justify-center text-sm text-muted">
        Opening your hotel…
      </div>
    );
  }
  // An outage is not a sign-in problem. Sending someone to sign in would only fail again.
  if (!value && query.isError && !(query.error instanceof ApiError && query.error.status > 0 && query.error.status < 500)) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-sm font-semibold">StayOps cannot be reached right now.</p>
        <p className="text-sm text-muted">Please try again in a moment.</p>
        <button type="button" className="text-sm text-primary underline" onClick={() => query.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  if (!value) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-sm font-semibold">Your session could not be loaded.</p>
        <a className="text-sm text-primary underline" href="/sign-in">
          Go to sign in
        </a>
      </div>
    );
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
