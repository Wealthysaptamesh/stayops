import { formatMoney } from '@stayops/domain';

export const money = (minor: number | null | undefined, currency = 'INR') => (minor === null || minor === undefined ? 'N/A' : formatMoney(minor, currency));

const toUtc = (date: string) => new Date(`${date.slice(0, 10)}T00:00:00Z`);

export const dateLabel = (date: string) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(toUtc(date));
export const dateShort = (date: string) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(toUtc(date));
export const weekday = (date: string) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' }).format(toUtc(date));
export const dayNumber = (date: string) => toUtc(date).getUTCDate();
export const dateTime = (instant: string | Date, timeZone = 'Asia/Kolkata') => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(instant));
export const percent = (bp: number | null | undefined) => (bp === null || bp === undefined ? 'N/A' : `${(bp / 100).toFixed(1)}%`);

/** Rupees typed by a person into integer paise. Returns null for anything that is not a valid amount. */
export function parseRupees(value: string): number | null {
  const clean = value.replace(/[₹,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}

export const rupeesInput = (minor: number) => (minor / 100).toFixed(minor % 100 === 0 ? 0 : 2);

/** Stock is held in thousandths of a unit. */
export const quantity = (milli: number, unit = '') => `${(milli / 1000).toLocaleString('en-IN', { maximumFractionDigits: 3 })}${unit ? ` ${unit}` : ''}`;

export function parseQuantity(value: string): number | null {
  const clean = value.replace(/[,\s]/g, '');
  if (!/^\d+(\.\d{1,3})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 1000);
}

export const timeOnly = (instant: string | Date, timeZone = 'Asia/Kolkata') => new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(instant));

export const SOURCE_LABEL: Record<string, string> = { ota: 'OTA', website: 'Website', walk_in: 'Walk-in', phone: 'Phone', whatsapp: 'WhatsApp', corporate: 'Corporate', agent: 'Agent', other: 'Other' };

export const STATUS_LABEL: Record<string, string> = { held: 'Held', confirmed: 'Confirmed', checked_in: 'In house', checked_out: 'Checked out', cancelled: 'Cancelled', no_show: 'No-show' };

export const STATUS_TONE = { held: 'warning', confirmed: 'info', checked_in: 'success', checked_out: 'neutral', cancelled: 'neutral', no_show: 'danger' } as const;

export const CONDITION_LABEL: Record<string, string> = { dirty: 'Dirty', cleaning: 'Being cleaned', clean: 'Clean, awaiting inspection', ready: 'Ready' };

export const CONDITION_TONE = { dirty: 'danger', cleaning: 'warning', clean: 'info', ready: 'success' } as const;

export const METHOD_LABEL: Record<string, string> = { cash: 'Cash', upi: 'UPI', bank_transfer: 'Bank transfer', gateway: 'Payment gateway', card_terminal: 'Card terminal', ota_collected: 'Paid through a settlement', company_credit: 'Paid through a settlement', settlement: 'Settlements received' };

export const PAYER_LABEL: Record<string, string> = { guest: 'Guest', company: 'Company', agent: 'Agent', ota: 'OTA' };

export const TASK_LABEL: Record<string, string> = { dirty: 'To clean', assigned: 'Assigned', cleaning: 'Cleaning', clean: 'Clean', inspected: 'Ready' };
