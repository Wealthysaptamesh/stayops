'use client';

import type { Permission } from '@stayops/domain';
import { clsx } from '@stayops/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useSession } from '@/lib/session';

const TABS: Array<{ href: string; label: string; permission: Permission }> = [
  { href: '/finance/cash-desk', label: 'Cash desk', permission: 'shift.manage' },
  { href: '/finance/balances', label: 'Guest balances', permission: 'folio.read' },
  { href: '/finance/settlements', label: 'Settlements', permission: 'settlement.manage' },
  { href: '/finance/bills', label: 'Vendor bills', permission: 'bill.read' },
  { href: '/finance/expenses', label: 'Expenses', permission: 'expense.create' },
  { href: '/finance/ledger', label: 'Ledger', permission: 'ledger.read' },
  { href: '/finance/day-close', label: 'Day close', permission: 'day_close.read' },
];

export default function FinanceLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { can } = useSession();
  return (
    <div className="mx-auto max-w-6xl">
      <nav aria-label="Finance" className="mb-4 flex gap-1 overflow-x-auto border-b border-line">
        {TABS.filter((t) => can(t.permission)).map((t) => {
          const active = pathname.startsWith(t.href);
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
