// Staff screens refresh themselves every few seconds, and every refresh reaches the database. The hosted database
// sleeps only after five quiet minutes, and its free plan counts every minute it is awake. A screen left open at the
// desk would keep it awake all day. So screens refresh only while someone is using them: the query client treats a
// quiet or hidden screen as unfocused, which pauses every interval refresh, and refetches as soon as someone is back.

/** How long without a key press, click, touch or scroll before a screen stops refreshing. */
export const IDLE_AFTER_MS = 3 * 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

interface Options {
  idleAfterMs: number;
  /** Called once at the start, then only when the answer changes. */
  onChange: (active: boolean) => void;
  /** Where input arrives: `window` in the app. */
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  document: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { readonly visibilityState: string };
}

/** Reports whether someone is using the screen. Returns a function that stops watching. */
export function watchActivity({ idleAfterMs, onChange, target, document }: Options): () => void {
  let lastInput = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = document.visibilityState !== 'hidden';

  const set = (next: boolean) => {
    if (next === active) return;
    active = next;
    onChange(active);
  };

  // One timer for the whole idle period, re-armed only when it fires early, so a moving pointer costs nothing.
  const arm = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(check, delay);
  };
  const check = () => {
    timer = undefined;
    const quietFor = Date.now() - lastInput;
    if (quietFor >= idleAfterMs) set(false);
    else arm(idleAfterMs - quietFor);
  };

  const onInput = () => {
    if (document.visibilityState === 'hidden') return;
    lastInput = Date.now();
    if (!active) set(true);
    if (timer === undefined) arm(idleAfterMs);
  };

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      clearTimeout(timer);
      timer = undefined;
      set(false);
    } else {
      onInput();
    }
  };

  for (const type of INPUT_EVENTS) target.addEventListener(type, onInput, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  onChange(active);
  if (active) arm(idleAfterMs);

  return () => {
    clearTimeout(timer);
    timer = undefined;
    for (const type of INPUT_EVENTS) target.removeEventListener(type, onInput);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
