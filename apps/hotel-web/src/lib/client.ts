export class PublicError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Array<{ path: string; message: string }> = [],
  ) {
    super(message);
  }
}

/** The hotel's path prefix the layout rendered into the page, so calls go through this hotel's address. */
function siteBase(): string {
  return typeof document === 'undefined' ? '' : (document.documentElement.dataset.siteBase ?? '');
}

export async function publicApi<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${siteBase()}/api/public${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new PublicError(0, 'network', 'We could not reach the hotel. Please check your connection and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new PublicError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? 'Something went wrong. Please try again.', data?.error?.fields);
  return data as T;
}

const CONSENT_KEY = 'stayops:analytics-consent';
const SESSION_KEY = 'stayops:analytics-session';

export function readConsent(): boolean | null {
  try {
    const value = window.localStorage.getItem(CONSENT_KEY);
    return value === null ? null : value === 'yes';
  } catch {
    return false;
  }
}

export function writeConsent(allowed: boolean): void {
  try {
    window.localStorage.setItem(CONSENT_KEY, allowed ? 'yes' : 'no');
    if (!allowed) window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Without storage the visitor simply stays unmeasured.
  }
}

/**
 * Optional measurement only. Nothing is sent without consent, and it never includes names, contact details or payment
 * details. A failure here is ignored, because booking must work with or without it.
 */
export function track(kind: 'session' | 'search' | 'results' | 'checkout' | 'booking', bookingRef?: string): void {
  if (readConsent() !== true) return;
  try {
    let session = window.sessionStorage.getItem(SESSION_KEY);
    if (!session) {
      session = crypto.randomUUID();
      window.sessionStorage.setItem(SESSION_KEY, session);
    }
    const params = new URLSearchParams(window.location.search);
    const campaign = params.get('utm_source') ? { source: params.get('utm_source') as string, medium: params.get('utm_medium') ?? '', campaign: params.get('utm_campaign') ?? '' } : undefined;
    void publicApi('/events', { sessionId: session, kind, consent: true, campaign, bookingRef }).catch(() => undefined);
  } catch {
    // Measurement never interrupts a guest.
  }
}
