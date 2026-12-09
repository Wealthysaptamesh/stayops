'use client';

import type { Permission } from '@stayops/domain';
import { Badge, Button, clsx, SimulatedBadge } from '@stayops/ui';
import { focusManager, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, BedDouble, CalendarDays, Globe, IndianRupee, LayoutDashboard, Link2, LogOut, Menu, Plug, Plus, Search, Settings, Sparkles, Tag, Upload, Wrench, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { NewBookingDrawer, type BookingPrefill } from '@/components/new-booking';
import { api } from '@/lib/api';
import { dateLabel } from '@/lib/format';
import { homeFor, useSession } from '@/lib/session';
import { SIGNED_OUT_PATH, startSigningOut } from '@/lib/sign-in-path';
import { staleDateNotice } from '@/lib/stale-date';
import { createContext, useContext } from 'react';

interface NavItem {
  href: string;
  label: string;
  icon: typeof LayoutDashboard;
  permission: Permission;
  match: string;
}

const NAV: NavItem[] = [
  { href: '/today', label: 'Today', icon: LayoutDashboard, permission: 'reservation.read', match: '/today' },
  { href: '/calendar', label: 'Calendar', icon: CalendarDays, permission: 'inventory.read', match: '/calendar' },
  { href: '/reservations', label: 'Reservations', icon: BedDouble, permission: 'reservation.read', match: '/reservations' },
  { href: '/revenue', label: 'Revenue', icon: Tag, permission: 'pricing.read', match: '/revenue' },
  { href: '/operations', label: 'Operations', icon: Wrench, permission: 'housekeeping.read', match: '/operations' },
  { href: '/finance', label: 'Finance', icon: IndianRupee, permission: 'folio.read', match: '/finance' },
  { href: '/reports', label: 'Reports', icon: BarChart3, permission: 'report.read', match: '/reports' },
  { href: '/website', label: 'Website', icon: Globe, permission: 'website.read', match: '/website' },
];

interface ShellActions {
  openNewBooking: (prefill?: BookingPrefill) => void;
}

const ShellContext = createContext<ShellActions>({ openNewBooking: () => undefined });
export const useShell = () => useContext(ShellContext);

function ConnectionHealth() {
  const { base, can } = useSession();
  const query = useQuery({
    queryKey: ['channels', base],
    queryFn: () => api<{ connections: Array<{ state: string; failed: number; unknown: number; simulated: boolean }> }>(`${base}/channels`),
    enabled: can('distribution.read'),
    refetchInterval: 10_000,
  });
  if (!can('distribution.read')) return null;
  const connections = query.data?.connections ?? [];
  const problems = connections.reduce((s, c) => s + c.failed + c.unknown, 0) + connections.filter((c) => c.state === 'degraded').length;
  const simulated = connections.some((c) => c.simulated);
  const offline = query.isError;
  const label = offline ? 'Status unknown' : !connections.length ? 'No channels' : problems ? `${problems} channel ${problems === 1 ? 'issue' : 'issues'}` : 'Channels OK';
  return (
    <Link href="/settings/channels" className="hidden items-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-[13px] hover:bg-subtle sm:inline-flex">
      <Plug aria-hidden className="size-4 text-muted" />
      <span className={clsx(problems || offline ? 'font-medium text-warning' : 'text-muted')}>{label}</span>
      {simulated && <SimulatedBadge />}
    </Link>
  );
}

// Screens stop refreshing while nobody uses them (`lib/activity.ts`). Say so, so a board left on the desk is not
// mistaken for a live one.
function PausedNote() {
  const live = useSyncExternalStore(
    (onChange) => focusManager.subscribe(onChange),
    () => focusManager.isFocused(),
    () => true,
  );
  return (
    <span role="status" className="text-xs text-muted">
      {!live && (
        <>
          <span className="hidden xl:inline">Updates paused. Move the mouse or press a key to refresh.</span>
          <span className="xl:hidden">Updates paused</span>
        </>
      )}
    </span>
  );
}

function PropertySwitcher() {
  const { session, property, setPropertyId } = useSession();
  if (session.properties.length < 2) return <p className="truncate text-sm font-semibold">{property.propertyName}</p>;
  return (
    <label className="flex items-center gap-2 text-sm font-semibold">
      <span className="sr-only">Property</span>
      <select className="h-9 max-w-52 rounded-[var(--radius-control)] border border-line-strong bg-surface px-2 text-sm font-semibold" value={property.propertyId} onChange={(e) => setPropertyId(e.target.value)}>
        {session.properties.map((p) => (
          <option key={p.propertyId} value={p.propertyId}>
            {p.propertyName}
          </option>
        ))}
      </select>
    </label>
  );
}

function GlobalSearch() {
  const router = useRouter();
  const [q, setQ] = useState('');
  const { can } = useSession();
  if (!can('reservation.read')) return null;
  function submit(e: FormEvent) {
    e.preventDefault();
    router.push(`/reservations?search=${encodeURIComponent(q.trim())}`);
  }
  return (
    <form role="search" onSubmit={submit} className="hidden min-w-0 flex-1 md:block md:max-w-xs">
      <label className="relative block">
        <span className="sr-only">Search reservations by guest, code or phone</span>
        <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Guest, code or phone" className="h-9 w-full rounded-[var(--radius-control)] border border-line bg-canvas pr-3 pl-9 text-sm placeholder:text-muted" />
      </label>
    </form>
  );
}

function SidebarLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const { can } = useSession();
  return (
    <ul className="flex flex-col gap-0.5">
      {NAV.filter((n) => can(n.permission) || (n.href === '/finance' && can('ledger.read')) || (n.href === '/operations' && (can('stock.read') || can('attendance.read')))).map((n) => {
        const active = pathname.startsWith(n.match);
        const Icon = n.icon;
        return (
          <li key={n.href}>
            <Link
              href={n.href}
              onClick={onNavigate}
              aria-current={active ? 'page' : undefined}
              className={clsx(
                'flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm transition-colors duration-[var(--duration-fast)]',
                active ? 'bg-primary font-medium text-white' : 'text-ink hover:bg-subtle',
              )}
            >
              <Icon aria-hidden className="size-4" />
              {n.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function UserBlock() {
  const { property, session } = useSession();
  const client = useQueryClient();
  async function signOut() {
    startSigningOut();
    const out = await api<{ logoutUrl?: string | null }>('/auth/sign-out', { method: 'POST' }).catch(() => null);
    client.clear();
    // With a real provider its own session ends too, or the next sign-in would pass straight through.
    window.location.assign(out?.logoutUrl ?? SIGNED_OUT_PATH);
  }
  return (
    <div className="border-t border-line p-3">
      {session.identityProvider === 'simulated' && <p className="mb-2 text-xs text-muted">Simulated sign-in. Synthetic data.</p>}
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-medium">{session.displayName}</span>
          <span className="block text-xs text-muted capitalize">{property.role}</span>
        </span>
        <Button variant="ghost" size="sm" onClick={signOut} aria-label="Sign out">
          <LogOut aria-hidden className="size-4" />
        </Button>
      </div>
    </div>
  );
}

const TITLE_ACTION_PATHS = ['/today', '/calendar', '/reservations'];

export function AppShell({ children }: { children: ReactNode }) {
  const { property, can } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const [mobileNav, setMobileNav] = useState(false);
  const [booking, setBooking] = useState<{ open: boolean; prefill?: BookingPrefill }>({ open: false });

  // A role without the desk view lands on what it can use rather than on a permission error.
  useEffect(() => {
    if (pathname.startsWith('/today') && !can('reservation.read')) router.replace(homeFor(property));
  }, [pathname, can, property, router]);

  const showNewBooking = can('reservation.create') && TITLE_ACTION_PATHS.some((p) => pathname.startsWith(p));

  return (
    <ShellContext.Provider value={{ openNewBooking: (prefill) => setBooking({ open: true, prefill }) }}>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded-md focus:bg-surface focus:p-2">
        Skip to content
      </a>
      <div className="flex min-h-dvh">
        <nav aria-label="Primary" className="sticky top-0 hidden h-dvh w-56 shrink-0 flex-col border-r border-line bg-surface lg:flex">
          <div className="flex h-16 items-center gap-2 px-4">
            <Sparkles aria-hidden className="size-5 text-brass" />
            <span className="text-lg font-semibold tracking-tight text-primary">StayOps</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            <SidebarLinks />
            {can('property.read') && (
              <div className="mt-4 border-t border-line pt-3">
                <Link href="/settings" aria-current={pathname === '/settings' ? 'page' : undefined} className={clsx('flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle', pathname === '/settings' && 'bg-subtle font-medium')}>
                  <Settings aria-hidden className="size-4" />
                  Settings
                </Link>
                {can('distribution.read') && (
                  <Link href="/settings/channels" aria-current={pathname.startsWith('/settings/channels') ? 'page' : undefined} className={clsx('flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle', pathname.startsWith('/settings/channels') && 'bg-subtle font-medium')}>
                    <Plug aria-hidden className="size-4" />
                    Channels
                  </Link>
                )}
                {can('inventory.configure') && (
                  <Link href="/settings/linked-rooms" aria-current={pathname.startsWith('/settings/linked-rooms') ? 'page' : undefined} className={clsx('flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle', pathname.startsWith('/settings/linked-rooms') && 'bg-subtle font-medium')}>
                    <Link2 aria-hidden className="size-4" />
                    Linked rooms
                  </Link>
                )}
                {can('import.manage') && (
                  <Link href="/settings/import" aria-current={pathname.startsWith('/settings/import') ? 'page' : undefined} className={clsx('flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle', pathname.startsWith('/settings/import') && 'bg-subtle font-medium')}>
                    <Upload aria-hidden className="size-4" />
                    Import
                  </Link>
                )}
              </div>
            )}
          </div>
          <UserBlock />
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-line bg-surface px-4">
            <div className="min-w-0 shrink">
              <PropertySwitcher />
            </div>
            <Badge tone="brass">
              <span className="sr-only">Business date </span>
              {dateLabel(property.businessDate)}
            </Badge>
            <GlobalSearch />
            <div className="ml-auto flex items-center gap-2">
              <PausedNote />
              <ConnectionHealth />
              {showNewBooking && (
                <Button variant="primary" aria-label="New booking" onClick={() => setBooking({ open: true })}>
                  <Plus aria-hidden className="size-4" />
                  {/* On a phone the plus alone keeps the hotel name readable. */}
                  <span className="hidden sm:inline">New booking</span>
                </Button>
              )}
            </div>
          </header>
          {/* A missed day close shows on every page until it is fixed. */}
          {staleDateNotice(property.daysBehind) && (
            <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm text-warning">
              <span className="font-medium">{staleDateNotice(property.daysBehind)}</span>
              {can('day_close.read') && (
                <Link href="/finance/day-close" className="font-semibold underline">
                  Go to Day close
                </Link>
              )}
            </div>
          )}
          <main id="main" tabIndex={-1} className="min-w-0 flex-1 p-4 pb-20 lg:p-6 lg:pb-6">
            {children}
          </main>
        </div>
      </div>

      {mobileNav && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <div className="absolute inset-0 bg-ink/30" onClick={() => setMobileNav(false)} />
          <div className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-surface">
            <div className="flex h-16 items-center justify-between px-4">
              <span className="text-lg font-semibold text-primary">StayOps</span>
              <Button variant="ghost" size="sm" aria-label="Close navigation" onClick={() => setMobileNav(false)} autoFocus>
                <X aria-hidden className="size-5" />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
              <SidebarLinks onNavigate={() => setMobileNav(false)} />
              {can('property.read') && (
                <Link href="/settings" onClick={() => setMobileNav(false)} className="mt-2 flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle">
                  <Settings aria-hidden className="size-4" />
                  Settings
                </Link>
              )}
              {can('distribution.read') && (
                <Link href="/settings/channels" onClick={() => setMobileNav(false)} className="mt-2 flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle">
                  <Plug aria-hidden className="size-4" />
                  Channels
                </Link>
              )}
              {can('inventory.configure') && (
                <Link href="/settings/linked-rooms" onClick={() => setMobileNav(false)} className="flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle">
                  <Link2 aria-hidden className="size-4" />
                  Linked rooms
                </Link>
              )}
              {can('import.manage') && (
                <Link href="/settings/import" onClick={() => setMobileNav(false)} className="flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-sm hover:bg-subtle">
                  <Upload aria-hidden className="size-4" />
                  Import
                </Link>
              )}
            </div>
            <UserBlock />
          </div>
        </div>
      )}

      {/* Phones get the four jobs a manager reaches for on the move. */}
      <nav aria-label="Quick" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line bg-surface lg:hidden">
        {[
          { href: '/today', label: 'Today', icon: LayoutDashboard, p: 'reservation.read' as Permission },
          { href: '/reservations', label: 'Bookings', icon: BedDouble, p: 'reservation.read' as Permission },
          { href: '/operations', label: 'Rooms', icon: Wrench, p: 'housekeeping.read' as Permission },
        ]
          .filter((i) => can(i.p))
          .map((i) => {
            const Icon = i.icon;
            const active = pathname.startsWith(i.href);
            return (
              <Link key={i.href} href={i.href} aria-current={active ? 'page' : undefined} className={clsx('flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px]', active ? 'font-semibold text-primary' : 'text-muted')}>
                <Icon aria-hidden className="size-5" />
                {i.label}
              </Link>
            );
          })}
        <button type="button" onClick={() => setMobileNav(true)} className="flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] text-muted">
          <Menu aria-hidden className="size-5" />
          More
        </button>
      </nav>

      <NewBookingDrawer open={booking.open} prefill={booking.prefill} onOpenChange={(open) => setBooking((b) => ({ ...b, open }))} />
    </ShellContext.Provider>
  );
}
