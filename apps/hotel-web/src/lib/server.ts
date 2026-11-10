import { headers } from 'next/headers';
import { upstreamHeaders } from './upstream';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

export interface SitePayload {
  hotel: { name: string; checkInTime: string; checkOutTime: string; currency: string; timezone: string; address: string };
  content: {
    heading?: string;
    tagline?: string;
    about?: string;
    address?: string;
    phone?: string;
    email?: string;
    policies?: string;
    amenities?: string[];
    primaryColor?: string;
  };
  rooms: Array<{ name: string; description: string; maxOccupancy: number }>;
  businessDate: string;
  paymentsSimulated: boolean;
}

/**
 * The API resolves the tenant from this verified address: the host, or host/<hotel> on a shared booking host. The
 * middleware sets x-site-address on every request and overwrites anything the browser sent, so no tenant identifier
 * ever comes from the browser. The host is only a fallback.
 */
export async function currentHost(): Promise<string> {
  const h = await headers();
  return h.get('x-site-address') ?? h.get('host') ?? 'localhost:3001';
}

/** This hotel's path prefix: '' on its own domain, '/<hotel>' on a shared booking host. */
export async function siteBase(): Promise<string> {
  return (await headers()).get('x-site-base') ?? '';
}

export async function publicGet<T>(path: string): Promise<{ status: number; data: T | null; error: string | null }> {
  const host = await currentHost();
  // A page render counts against the visitor who asked for it, not against this server.
  const forwardedFor = (await headers()).get('x-forwarded-for');
  try {
    // Hotel data is per-host and availability changes constantly, so nothing here is cached.
    const res = await fetch(`${API_URL}/v1/public${path}`, { headers: upstreamHeaders(host, forwardedFor), cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { status: res.status, data: null, error: body?.error?.message ?? 'Something went wrong' };
    return { status: res.status, data: body as T, error: null };
  } catch {
    return { status: 503, data: null, error: 'Booking is temporarily unavailable. Please try again shortly.' };
  }
}

export const getSite = () => publicGet<SitePayload>('/site');
