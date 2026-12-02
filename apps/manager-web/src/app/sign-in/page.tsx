import { DEMO_ACCOUNTS } from '@stayops/contracts';
import { Notice } from '@stayops/ui';
import { ArrowRight, Sparkles } from 'lucide-react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { CSSProperties } from 'react';
import { startPath } from '@/lib/sign-in-path';
import { shouldStartAutomatically } from './auto-sign-in';
import { BACKDROP_FALLBACK } from './backdrop';
import { DevPicker } from './dev-picker';
import { SignInScene } from './sign-in-scene';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

const REFUSALS: Record<string, string> = {
  not_linked: 'This account is not set up at any hotel. Ask your hotel manager to add you.',
  no_access: 'This account has no active access to a hotel. Ask your hotel manager.',
  mfa_required: 'Your role needs multi-factor sign-in. Turn it on with your identity provider, then sign in again.',
  expired: 'That sign-in took too long or was started elsewhere. Please try again.',
  failed: 'That sign-in could not be verified. Please try again.',
  unavailable: 'The sign-in service cannot be reached right now. Please try again shortly.',
  loop: 'Automatic sign-in did not finish. Please use the button below.',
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

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string; signed_out?: string; returnTo?: string }> }) {
  const { error, signed_out, returnTo } = await searchParams;
  const mode = await signInMode();
  // Opening the app goes straight through the identity provider. This page shows itself only to explain a refusal,
  // after signing out, or when automatic sign-in keeps coming back here. See docs/decisions/0010-google-sign-in.md.
  if (shouldStartAutomatically({ mode, error, signed_out })) redirect(returnTo ? `/sign-in/continue?returnTo=${encodeURIComponent(returnTo)}` : '/sign-in/continue');
  const signedOut = Boolean(signed_out);
  // A production build never offers the picker, whatever the API says. The accounts reach the browser only through this prop.
  const picker = mode === 'simulated' && process.env.NODE_ENV !== 'production';
  const refusal = error ? (REFUSALS[error] ?? REFUSALS.failed) : null;

  return (
    <div className="relative isolate min-h-dvh overflow-hidden" style={{ background: BACKDROP_FALLBACK }}>
      <SignInScene />
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col items-center justify-center gap-6 px-4 py-10 text-center">
        <div className="flex flex-col items-center">
          <p className="sign-in-intro inline-flex items-center gap-2 text-4xl font-semibold tracking-tight text-[#172B45]" style={{ '--intro-delay': '0ms' } as CSSProperties}>
            <Sparkles aria-hidden className="size-7 text-brass" />
            StayOps
          </p>
          <p className="sign-in-intro mt-2 text-sm font-semibold text-[#647081]" style={{ '--intro-delay': '90ms' } as CSSProperties}>
            One calm workspace for bookings, rooms, revenue and the daily close.
          </p>
          <h1 className="sign-in-intro mt-6 text-lg font-semibold text-[#20344F]" style={{ '--intro-delay': '180ms' } as CSSProperties}>
            {picker ? 'Choose a demonstration account' : signedOut ? 'You are signed out' : 'Sign in'}
          </h1>
          {picker && <p className="mt-1 text-sm text-muted">Synthetic hotels and synthetic data. Each role sees only what that role is allowed to see.</p>}
          {/* Google has no way to end its own session from here, so say so: a shared computer may still be signed in to it. */}
          {signedOut && !picker && <p className="mt-1 text-sm text-[#647081]">You may still be signed in to Google on this browser. Signing in again lets you choose the account.</p>}
        </div>
        {refusal && <Notice tone="error" className="w-full text-left">{refusal}</Notice>}
        {picker && (
          <div className="flex w-full flex-col gap-6 text-left">
            <Notice tone="warning" title="Development sign-in">
              There is no password here because identity is simulated. A managed identity provider replaces this page before any real use.
            </Notice>
            <DevPicker accounts={DEMO_ACCOUNTS.map(({ subject, name, role, hotel, home }) => ({ subject, name, role, hotel, home }))} />
          </div>
        )}
        {mode === 'oidc' && (
          // A plain link: the browser must leave for the identity provider, and this redirect is not a fetch.
          <a
            href={startPath(returnTo)}
            className="sign-in-intro group inline-flex h-12 w-full max-w-72 items-center justify-center gap-2 rounded-[var(--radius-control)] bg-primary px-5 text-sm font-medium text-white shadow-[0_10px_30px_-12px_rgba(23,77,64,0.55)] transition-[background-color,transform,box-shadow] duration-[var(--duration-base)] ease-[var(--ease-standard)] hover:-translate-y-0.5 hover:bg-primary-hover hover:shadow-[0_14px_34px_-12px_rgba(23,77,64,0.6)] active:translate-y-0"
            style={{ '--intro-delay': '270ms' } as CSSProperties}
          >
            {signedOut ? 'Sign in again' : 'Continue to sign in'}
            <ArrowRight aria-hidden className="size-4 transition-transform duration-[var(--duration-base)] ease-[var(--ease-standard)] group-hover:translate-x-0.5" />
          </a>
        )}
        {!picker && mode !== 'oidc' && <Notice tone="error" className="w-full text-left">Sign-in is not available right now. Please try again shortly.</Notice>}
      </main>
    </div>
  );
}
