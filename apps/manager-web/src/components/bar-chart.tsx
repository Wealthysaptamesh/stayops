'use client';

import { clsx } from '@stayops/ui';
import { useId, useState } from 'react';
import { dateShort, weekday } from '@/lib/format';

export interface BarDatum {
  date: string;
  value: number;
  label: string;
}

/**
 * One measure, one axis, one hue. The title names the series, so there is no legend.
 * Every bar has a hover and focus tooltip, and the same numbers are one click away as a table.
 */
export function BarChart({ title, data, formatAxis, height = 148 }: { title: string; data: BarDatum[]; formatAxis: (value: number) => string; height?: number }) {
  const id = useId();
  const [active, setActive] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const max = Math.max(...data.map((d) => d.value), 1);
  const labelEvery = data.length > 16 ? Math.ceil(data.length / 8) : data.length > 9 ? 2 : 1;
  const hovered = active === null ? null : data[active];

  return (
    <figure className="m-0">
      <figcaption className="flex items-center justify-between gap-2">
        <span id={id} className="text-sm font-semibold">
          {title}
        </span>
        <button type="button" className="text-xs font-medium text-primary hover:underline" aria-pressed={asTable} onClick={() => setAsTable((t) => !t)}>
          {asTable ? 'Show chart' : 'Show table'}
        </button>
      </figcaption>
      {asTable ? (
        <div className="mt-2 max-h-56 overflow-y-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col" className="py-1 text-left text-xs font-medium text-muted">Date</th>
                <th scope="col" className="py-1 text-right text-xs font-medium text-muted">Value</th>
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.date} className="border-t border-line/70">
                  <td className="py-1">{dateShort(d.date)}</td>
                  <td className="tabular py-1 text-right">{d.label}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative mt-2 pl-14">
          <div aria-hidden className="tabular absolute inset-y-0 left-0 flex w-12 flex-col justify-between pb-5 text-right text-[11px] text-muted">
            <span>{formatAxis(max)}</span>
            <span>{formatAxis(0)}</span>
          </div>
          <div role="group" aria-labelledby={id} className="relative" onPointerLeave={() => setActive(null)}>
            <div className="relative flex items-end gap-0.5 border-b border-line-strong" style={{ height }}>
              {data.map((d, i) => (
                <button
                  key={d.date}
                  type="button"
                  aria-label={`${dateShort(d.date)}: ${d.label}`}
                  onPointerEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  className="group flex h-full min-w-0 flex-1 items-end"
                >
                  <span
                    className={clsx('block w-full rounded-t-[4px] transition-opacity duration-[var(--duration-fast)]', active !== null && active !== i ? 'bg-primary/45' : 'bg-primary')}
                    style={{ height: d.value > 0 ? `${Math.max((d.value / max) * 100, 1.5)}%` : 0 }}
                  />
                </button>
              ))}
            </div>
            <div aria-hidden className="tabular mt-1 flex gap-0.5 text-[11px] text-muted">
              {data.map((d, i) => (
                <span key={d.date} className="min-w-0 flex-1 overflow-visible text-center whitespace-nowrap">
                  {i % labelEvery === 0 ? dateShort(d.date).split(' ')[0] : ''}
                </span>
              ))}
            </div>
            {hovered && active !== null && (
              <div
                className="pointer-events-none absolute -top-1 z-10 -translate-x-1/2 rounded-md border border-line bg-surface px-2 py-1 text-xs shadow-sm"
                style={{ left: `${Math.min(Math.max(((active + 0.5) / data.length) * 100, 12), 88)}%` }}
              >
                <span className="block text-muted">{weekday(hovered.date)}, {dateShort(hovered.date)}</span>
                <span className="tabular font-semibold">{hovered.label}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </figure>
  );
}
