'use client';

import { Button } from '@stayops/ui';
import { useEffect, useState } from 'react';
import { readConsent, track, writeConsent } from '@/lib/client';

/** Declining changes nothing about booking. It only means this visit is not measured. */
export function ConsentBanner() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const value = readConsent();
    setShow(value === null);
    if (value === true) track('session');
  }, []);

  if (!show) return null;
  return (
    <aside aria-label="Analytics choice" className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface p-4 shadow-lg">
      <div className="mx-auto flex max-w-3xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted">May we measure how this site is used? We never record your name, contact details or payment details, and booking works the same either way.</p>
        <div className="flex shrink-0 gap-2">
          <Button onClick={() => { writeConsent(false); setShow(false); }}>Decline</Button>
          <Button variant="primary" onClick={() => { writeConsent(true); setShow(false); track('session'); }}>Allow</Button>
        </div>
      </div>
    </aside>
  );
}
