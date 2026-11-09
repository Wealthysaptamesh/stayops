import { DEMO_ACCOUNTS } from '@stayops/contracts';
import { Notice } from '@stayops/ui';
import { headers } from 'next/headers';
import { DevPicker } from './dev-picker';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

const REFUSALS: Record<string, string> = {
  not_linked: 'This account is not set up at any hotel. Ask your hotel manager to add you.',
  no_access: 'This account has no active access to a hotel. Ask your hotel manager.',
  mfa_required: 'Your role needs multi-factor sign-in. Turn it on with your identity provider, then sign in again.',
  expired: 'That sign-in took too long or was started elsewhere. Please try again.',
  failed: 'That sign-in could not be verified. Please try again.',
  unavailable: 'The sign-in service cannot be reached right now. Please try again shortly.',
};

/** The API decides, and its answer is checked here at request time rather than built into the page. */
async function signInMode(): Promise<string> {
  const forwardedFor = (await headers()).get('x-forwarded-for');
  const requestHeaders: Record<string, string> = {};
  if (forwardedFor) requestHeaders['X-Forwarded-For'] = forwardedFor;
  if (process.env.STAYOPS_API_BYPASS_SECRET) {
    requestHeaders['x-vercel-protection-bypass'] = process.env.STAYOPS_API_BYPASS_SECRET;
  }
  try {
    const res = await fetch(`${API_URL}/v1/auth/config`, { cache: 'no-store', headers: requestHeaders });
    if (!res.ok) return 'unavailable';
    return ((await res.json()) as { mode: string }).mode;
  } catch {
    return 'unavailable';
  }
}

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const mode = await signInMode();
  // A production build never offers the picker, whatever the API says. The accounts reach the browser only through this prop.
  const picker = mode === 'simulated' && process.env.NODE_ENV !== 'production';
  const refusal = error ? (REFUSALS[error] ?? REFUSALS.failed) : null;

  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-6 px-4 py-10">
      <div>
        <p className="text-2xl font-semibold tracking-tight text-primary">StayOps</p>
        <h1 className="mt-2 text-lg font-semibold">{picker ? 'Choose a demonstration account' : 'Sign in'}</h1>
        {picker && <p className="mt-1 text-sm text-muted">Synthetic hotels and synthetic data. Each role sees only what that role is allowed to see.</p>}
      </div>
      {refusal && <Notice tone="error">{refusal}</Notice>}
      {picker && (
        <>
          <Notice tone="warning" title="Development sign-in">
            There is no password here because identity is simulated. A managed identity provider replaces this page before any real use.
          </Notice>
          <DevPicker accounts={DEMO_ACCOUNTS.map(({ subject, name, role, hotel, home }) => ({ subject, name, role, hotel, home }))} />
        </>
      )}
      {mode === 'oidc' && (
        // A plain link: the browser must leave for the identity provider, and this redirect is not a fetch.
        <a href="/api/auth/oidc/start" className="inline-flex h-11 items-center justify-center rounded-[var(--radius-control)] bg-primary px-5 text-sm font-medium text-white hover:bg-primary-hover">
          Continue to sign in
        </a>
      )}
      {!picker && mode !== 'oidc' && <Notice tone="error">Sign-in is not available right now. Please try again shortly.</Notice>}
    </main>
  );
}
