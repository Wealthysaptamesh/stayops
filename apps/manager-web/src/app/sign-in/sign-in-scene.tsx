'use client';

import { clsx } from '@stayops/ui';
import { useEffect, useRef, useState } from 'react';
import { BACKDROP_RGB } from './backdrop';
import { startGradientField } from './gradient-field';

/**
 * Starts the moving gradient once the page is in the browser, so signing in never waits for it. Until then, and for
 * visitors on a data-saver connection, the page shows the still CSS version underneath.
 */
export function SignInScene() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
    if (saveData) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return startGradientField(target, { reducedMotion, onFirstFrame: () => setVisible(true) });
  }, []);

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
      <canvas ref={canvas} className={clsx('block size-full transition-opacity duration-[1200ms] ease-out', visible ? 'opacity-100' : 'opacity-0')} />
      {/* A soft pool of the page colour behind the text keeps it readable whatever the gradient is doing. */}
      {/* Sized with a minimum, so on a phone the glow still reaches past the ends of the tagline. */}
      <div
        className="absolute top-1/2 left-1/2 h-[max(80%,600px)] w-[max(92%,680px)] -translate-x-1/2 -translate-y-1/2"
        style={{ background: `radial-gradient(closest-side, rgb(${BACKDROP_RGB} / 0.96) 0%, rgb(${BACKDROP_RGB} / 0.86) 45%, rgb(${BACKDROP_RGB} / 0) 100%)` }}
      />
    </div>
  );
}
