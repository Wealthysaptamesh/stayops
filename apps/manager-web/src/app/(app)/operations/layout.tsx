'use client';

import type { Permission } from '@stayops/domain';
import { clsx } from '@stayops/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useSession } from '@/lib/session';

const TABS: Array<{ href: string; label: string; permission: Permission; exact?: boolean }> = [
  { href: '/operations', label: 'Housekeeping', permission: 'housekeeping.read', exact: true },
  { href: '/operations/staff', label: 'Staff', permission: 'attendance.read' },
  { href: '/operations/stock', label: 'Stock', permission: 'stock.read' },
  { href: '/operations/purchases', label: 'Purchases', permission: 'purchase.read' },
  { href: '/operations/exceptions', label: 'Allocation exceptions', permission: 'reservation.read' },
];

export default function OperationsLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { can } = useSession();
  return (
    <div className="mx-auto max-w-6xl">
      <nav aria-label="Operations" className="mb-4 flex gap-1 overflow-x-auto border-b border-line">
        {TABS.filter((t) => can(t.permission)).map((t) => {
          const active = t.exact ? pathname === t.href : pathname.startsWith(t.href);
          return (
            <Link key={t.href} href={t.href} aria-current={active ? 'page' : undefined} className={clsx('border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors duration-[var(--duration-fast)]', active ? 'border-primary font-semibold text-primary' : 'border-transparent text-muted hover:text-ink')}>
              {t.label}
            </Link>
          );
        })}
      </nav>
      {children}
    </div>
  );
}
