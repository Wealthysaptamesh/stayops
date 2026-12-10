'use client';

import { Card, PageHeader } from '@stayops/ui';
import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { dateLabel } from '@/lib/format';
import { useSession } from '@/lib/session';
import { settingsSections } from '@/lib/settings-sections';

export default function SettingsPage() {
  const { property, can } = useSession();
  const sections = settingsSections(can);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <PageHeader title="Settings" description={`${property.propertyName} · your role: ${property.role}`} />
      <Card>
        <ul className="divide-y divide-line/70">
          {sections.map((s) => {
            const body = (
              <>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold">{s.title}</p>
                  <p className="mt-0.5 text-sm text-muted">{s.summary}</p>
                  {s.key === 'property' && (
                    <p className="mt-1 text-xs text-muted">
                      {property.timezone} · {property.currency} · business date {dateLabel(property.businessDate)}
                    </p>
                  )}
                </div>
                {s.href && <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />}
              </>
            );
            return (
              <li key={s.key}>
                {s.href ? (
                  <Link href={s.href} className="flex items-center gap-3 px-4 py-3 hover:bg-subtle">
                    {body}
                  </Link>
                ) : (
                  <div className="flex items-center gap-3 px-4 py-3">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
