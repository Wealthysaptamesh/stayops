/**
 * Which hotel a request is for. On a hotel's own domain that is the host. On a shared booking host, listed in
 * SHARED_SITE_HOSTS, every hotel lives under its own first path segment (book.stayops.co.in/<hotel>), and the rest of
 * the path is served by the same pages. The address is what the API resolves to a tenant; it is never taken from a
 * header the browser sends. See docs/production/DOMAINS.md.
 */
export interface SiteRoute {
  /** The site address the API looks up: `host` or `host/<hotel>`, lower case. */
  address: string;
  /** The path prefix every link inside this hotel's site starts with: '' or '/<hotel>'. */
  base: string;
  /** The path to serve, without the hotel's prefix. */
  pathname: string;
}

const HOTEL_PATH = /^[a-z0-9-]+$/;

/** In development the shared host is book.localhost:3001, where the seed puts both synthetic hotels. */
export function sharedHosts(value = process.env.SHARED_SITE_HOSTS ?? (process.env.NODE_ENV === 'development' ? 'book.localhost:3001' : '')): string[] {
  return (value ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function siteRoute(host: string, pathname: string, shared: string[]): SiteRoute {
  const h = host.toLowerCase();
  if (!shared.includes(h)) return { address: h, base: '', pathname };
  const [, first = '', ...rest] = pathname.split('/');
  const hotel = first.toLowerCase();
  // The bare shared host, or a first segment that cannot be a hotel's path, names no hotel. The API says so.
  if (!HOTEL_PATH.test(hotel)) return { address: h, base: '', pathname };
  return { address: `${h}/${hotel}`, base: `/${hotel}`, pathname: `/${rest.join('/')}` };
}

/** A link inside this hotel's site. */
export function sitePath(base: string, path: string): string {
  return path === '/' ? base || '/' : `${base}${path}`;
}
