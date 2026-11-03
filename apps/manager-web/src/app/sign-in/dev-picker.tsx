'use client';

import { Badge, Notice } from '@stayops/ui';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';

export interface DemoAccount {
  subject: string;
  name: string;
  role: string;
  hotel: string;
  home: string;
}

/** Development only. The server decides whether to render this, and passes the accounts in, so a production bundle holds none. */
export function DevPicker({ accounts }: { accounts: DemoAccount[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function signIn(subject: string, home: string) {
    setBusy(subject);
    setError(null);
    try {
      await api('/auth/dev-sign-in', { body: { subject } });
      window.location.assign(home);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  }

  return (
    <>
      {error && <Notice tone="error">{error}</Notice>}
      <ul className="flex flex-col gap-2">
        {accounts.map((a) => (
          <li key={a.subject}>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => signIn(a.subject, a.home)}
              className="flex w-full items-center justify-between gap-3 rounded-[var(--radius-card)] border border-line bg-surface px-4 py-3 text-left transition-colors duration-[var(--duration-fast)] hover:border-line-strong disabled:opacity-60"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">{a.name}</span>
                <span className="block truncate text-xs text-muted">{a.hotel}</span>
              </span>
              <Badge tone={busy === a.subject ? 'primary' : 'neutral'}>{busy === a.subject ? 'Signing in…' : a.role}</Badge>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
