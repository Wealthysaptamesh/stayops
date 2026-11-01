'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useSession } from '@/lib/session';

export default function FinanceIndex() {
  const router = useRouter();
  const { can } = useSession();
  useEffect(() => {
    router.replace(can('shift.manage') ? '/finance/cash-desk' : '/finance/balances');
  }, [can, router]);
  return null;
}
