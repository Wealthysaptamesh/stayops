'use client';

import { DEMO_ACCOUNTS } from '@stayops/contracts';
import { Badge, Notice } from '@stayops/ui';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';

export default function SignInPage() {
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
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-6 px-4 py-10">
      <div>
        <p className="text-2xl font-semibold tracking-tight text-primary">StayOps</p>
        <h1 className="mt-2 text-lg font-semibold">Choose a demonstration account</h1>
        <p className="mt-1 text-sm text-muted">Synthetic hotels and synthetic data. Each role sees only what that role is allowed to see.</p>
      </div>
      <Notice tone="warning" title="Development sign-in">
        There is no password here because identity is simulated. A managed identity provider replaces this page before any real use.
      </Notice>
      {error && <Notice tone="error">{error}</Notice>}
      <ul className="flex flex-col gap-2">
        {DEMO_ACCOUNTS.map((a) => (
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
    </main>
  );
}
