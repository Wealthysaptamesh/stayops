import { Sparkles } from 'lucide-react';
import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
      <p className="inline-flex items-center gap-2 text-2xl font-semibold tracking-tight text-[#172B45]">
        <Sparkles aria-hidden className="size-6 text-brass" />
        StayOps
      </p>
      <h1 className="text-lg font-semibold">This page does not exist</h1>
      <p className="text-sm text-muted">The address may be mistyped, or the page has moved. Nothing has changed in your hotel.</p>
      <Link href="/" className="inline-flex h-11 items-center rounded-[var(--radius-control)] bg-primary px-5 text-sm font-medium text-white hover:bg-primary-hover">
        Go to Today
      </Link>
    </main>
  );
}
