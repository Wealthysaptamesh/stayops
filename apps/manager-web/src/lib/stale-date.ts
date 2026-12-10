/**
 * What to say when the open business date trails the hotel's own date: a day close was missed, so today's charges,
 * arrivals and reports are being recorded against an old date. Nothing to say when the date is current.
 */
export function staleDateNotice(daysBehind: number): string | null {
  if (!(daysBehind > 0)) return null;
  const days = daysBehind === 1 ? '1 day' : `${daysBehind} days`;
  return `The business date is ${days} behind. Until the day is closed, new charges, arrivals and reports are recorded against the old date.`;
}
