'use client';

import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { IDLE_AFTER_MS, watchActivity } from '@/lib/activity';
import { ApiError } from '@/lib/api';

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 2_000,
            refetchOnWindowFocus: true,
            retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
          },
        },
      }),
  );
  // Interval refreshes run only while the query client thinks the screen is focused. A quiet screen counts as
  // unfocused, so the database can sleep; the first input refetches what is on screen (`refetchOnWindowFocus`).
  useEffect(
    () => watchActivity({ idleAfterMs: IDLE_AFTER_MS, target: window, document, onChange: (active) => focusManager.setFocused(active) }),
    [],
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
