'use client';

import { addDays } from '@stayops/domain';
import type { PropertyCatalog, QuoteResult } from '@stayops/services';
import { Button, Drawer, Field, Input, Notice, Select, Textarea } from '@stayops/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, errorMessage, fieldError, newKey } from '@/lib/api';
import { dateShort, money, parseRupees } from '@/lib/format';
import { useSession } from '@/lib/session';

export interface BookingPrefill {
  checkIn?: string;
  checkOut?: string;
  roomId?: string;
  productId?: string;
}

const SOURCES = [
  ['walk_in', 'Walk-in'],
  ['phone', 'Phone'],
  ['whatsapp', 'WhatsApp inquiry'],
  ['corporate', 'Corporate'],
  ['agent', 'Travel agent'],
  ['other', 'Other'],
] as const;

interface FormState {
  checkIn: string;
  checkOut: string;
  productId: string;
  ratePlanId: string;
  adults: number;
  children: number;
  roomId: string;
  fullName: string;
  phone: string;
  email: string;
  source: string;
  leadSource: string;
  payerType: string;
  companyId: string;
  notes: string;
  /** Rupees typed for a price a night set by hand. Empty means the rate card. */
  price: string;
}

/** The most a price a night may be set to by hand: ₹10,00,000, in paise. The API enforces the same limit. */
const MAX_NIGHTLY_MINOR = 100_000_000;

export function NewBookingDrawer({ open, onOpenChange, prefill }: { open: boolean; onOpenChange: (open: boolean) => void; prefill?: BookingPrefill }) {
  const { base, property, propertyId, can } = useSession();
  const router = useRouter();
  const client = useQueryClient();
  const today = property.businessDate;
  // Setting a booking's price by hand is a pricing decision; reception books at the rate card.
  const mayPrice = can('pricing.commit');
  const catalog = useQuery({ queryKey: ['catalog', propertyId], queryFn: () => api<PropertyCatalog>(`${base}/catalog`), enabled: open });
  const blank = (): FormState => ({ checkIn: prefill?.checkIn ?? today, checkOut: prefill?.checkOut ?? addDays(prefill?.checkIn ?? today, 1), productId: prefill?.productId ?? '', ratePlanId: '', adults: 2, children: 0, roomId: prefill?.roomId ?? '', fullName: '', phone: '', email: '', source: 'walk_in', leadSource: '', payerType: 'guest', companyId: '', notes: '', price: '' });
  const [form, setForm] = useState<FormState>(blank);
  // One key per drawer session, so a double click or a retry after a lost response cannot create two bookings.
  const keyRef = useRef(newKey());
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  useEffect(() => {
    if (open) {
      setForm(blank());
      keyRef.current = newKey();
      create.reset();
    }
    // Reset only when the drawer opens.
  }, [open]);

  const products = catalog.data?.products ?? [];
  const plans = catalog.data?.ratePlans ?? [];

  useEffect(() => {
    if (!catalog.data) return;
    setForm((f) => {
      let productId = f.productId;
      if (!productId && f.roomId) {
        const room = catalog.data?.rooms.find((r) => r.id === f.roomId);
        productId = products.find((p) => p.kind === 'room_type' && p.roomTypeId === room?.roomTypeId)?.id ?? '';
      }
      return { ...f, productId: productId || (products[0]?.id ?? ''), ratePlanId: f.ratePlanId || (plans[0]?.id ?? '') };
    });
    // Only when catalog data arrives or the drawer reopens.
  }, [catalog.data, open]);

  const selectedProduct = products.find((p) => p.id === form.productId);
  const roomOptions = useMemo(() => catalog.data?.rooms.filter((r) => r.roomTypeId === selectedProduct?.roomTypeId) ?? [], [catalog.data, selectedProduct]);
  const validDates = form.checkOut > form.checkIn;
  const typedPrice = mayPrice && form.price.trim() !== '';
  const parsedPrice = typedPrice ? parseRupees(form.price) : null;
  const priceError = !typedPrice
    ? undefined
    : parsedPrice === null || parsedPrice <= 0
      ? 'Enter an amount, for example 1500'
      : parsedPrice > MAX_NIGHTLY_MINOR
        ? 'The price a night can be at most ₹10,00,000'
        : undefined;
  /** The price a night set by hand, in paise, once it is a usable amount. */
  const nightlyRateMinor = typedPrice && !priceError ? (parsedPrice as number) : undefined;

  const quote = useQuery({
    queryKey: ['quote', propertyId, form.productId, form.ratePlanId, form.checkIn, form.checkOut, form.adults, form.children, nightlyRateMinor],
    queryFn: () => api<QuoteResult>(`${base}/quotes`, { body: { productId: form.productId, ratePlanId: form.ratePlanId, checkIn: form.checkIn, checkOut: form.checkOut, adults: form.adults, children: form.children, nightlyRateMinor } }),
    enabled: open && Boolean(form.productId && form.ratePlanId) && validDates && !priceError,
    retry: false,
  });

  const create = useMutation({
    mutationFn: () =>
      api<{ reservationId: string; code: string }>(`${base}/reservations`, {
        body: {
          source: form.source,
          guest: { fullName: form.fullName, phone: form.phone || undefined, email: form.email || undefined },
          payerType: form.payerType,
          companyId: form.payerType === 'company' ? form.companyId || undefined : undefined,
          leadSource: form.leadSource || undefined,
          notes: form.notes || undefined,
          items: [{ productId: form.productId, ratePlanId: form.ratePlanId, checkIn: form.checkIn, checkOut: form.checkOut, adults: form.adults, children: form.children, roomId: form.roomId || undefined, nightlyRateMinor }],
          idempotencyKey: keyRef.current,
        },
      }),
    onSuccess: (r) => {
      void client.invalidateQueries();
      onOpenChange(false);
      router.push(`/reservations/${r.reservationId}`);
    },
    onError: (e) => {
      // A rejected request created nothing, so a corrected retry is a new attempt.
      if (e instanceof ApiError && e.status !== 0) keyRef.current = newKey();
    },
  });

  const nights = validDates ? quote.data?.nights.length : undefined;
  const nameError = fieldError(create.error, 'guest.fullName') ?? (create.isError && !form.fullName.trim() ? 'Enter the guest name' : undefined);

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="New booking"
      description="Dates, room and guest. Everything else is optional."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={Boolean(priceError)} form="new-booking" type="submit">
            Create booking
          </Button>
        </>
      }
    >
      <form
        id="new-booking"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!priceError) create.mutate();
        }}
      >
        {create.isError && (
          <Notice tone="error" title={create.error instanceof ApiError && create.error.code === 'inventory_conflict' ? 'That room is not available' : 'The booking was not created'}>
            {errorMessage(create.error)} Your details are still here.
          </Notice>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Check-in" required>
            {(p) => <Input {...p} type="date" min={today} value={form.checkIn} onChange={(e) => { const v = e.target.value; setForm((f) => ({ ...f, checkIn: v, checkOut: f.checkOut > v ? f.checkOut : addDays(v, 1) })); }} />}
          </Field>
          <Field label="Check-out" required error={validDates ? undefined : 'Must be after check-in'}>
            {(p) => <Input {...p} type="date" min={form.checkIn ? addDays(form.checkIn, 1) : undefined} value={form.checkOut} onChange={(e) => set('checkOut', e.target.value)} />}
          </Field>
        </div>
        <Field label="Room type or product" required>
          {(p) => (
            <Select {...p} value={form.productId} onChange={(e) => setForm((f) => ({ ...f, productId: e.target.value, roomId: '' }))} disabled={!products.length}>
              {!products.length && <option>Loading…</option>}
              {products.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Adults">{(p) => <Input {...p} type="number" min={1} max={40} value={form.adults} onChange={(e) => set('adults', Number(e.target.value) || 1)} />}</Field>
          <Field label="Children">{(p) => <Input {...p} type="number" min={0} max={40} value={form.children} onChange={(e) => set('children', Number(e.target.value) || 0)} />}</Field>
          <Field label="Rate plan">
            {(p) => (
              <Select {...p} value={form.ratePlanId} onChange={(e) => set('ratePlanId', e.target.value)}>
                {plans.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.code}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        {mayPrice && (
          <Field
            label="Your price a night (₹)"
            hint="Optional. Replaces the rate card for this booking only. Tax is added as set up for the hotel."
            error={priceError ?? fieldError(create.error, 'items.0.nightlyRateMinor')}
          >
            {(p) => <Input {...p} inputMode="decimal" autoComplete="off" placeholder="Rate card" value={form.price} onChange={(e) => set('price', e.target.value)} />}
          </Field>
        )}

        <div aria-live="polite" className="rounded-[var(--radius-control)] border border-line bg-canvas px-3 py-2.5 text-sm">
          {quote.isFetching && !quote.data && <span className="text-muted">Checking price…</span>}
          {quote.isError && <span className="font-medium text-danger">{errorMessage(quote.error)}</span>}
          {quote.data && (
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-muted">
                {nights} night{nights === 1 ? '' : 's'}, {dateShort(form.checkIn)} to {dateShort(form.checkOut)}
              </span>
              <span className="tabular text-base font-semibold">{money(quote.data.totalMinor, quote.data.currency)}</span>
            </div>
          )}
          {quote.data && (
            <p className="tabular mt-0.5 text-xs text-muted">
              {quote.data.nightlyRateMinor !== undefined && <>Your price, {money(quote.data.nightlyRateMinor, quote.data.currency)} a night. </>}
              Includes {money(quote.data.nights.reduce((s, n) => s + n.taxMinor, 0), quote.data.currency)} tax. This price is saved with the booking.
            </p>
          )}
        </div>

        <Field label="Guest name" required error={nameError}>
          {(p) => <Input {...p} autoComplete="off" value={form.fullName} onChange={(e) => set('fullName', e.target.value)} />}
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Phone" error={fieldError(create.error, 'guest.phone')}>
            {(p) => <Input {...p} type="tel" autoComplete="off" value={form.phone} onChange={(e) => set('phone', e.target.value)} />}
          </Field>
          <Field label="Booked via">
            {(p) => (
              <Select {...p} value={form.source} onChange={(e) => set('source', e.target.value)}>
                {SOURCES.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        <details className="rounded-[var(--radius-control)] border border-line px-3 py-2.5">
          <summary className="text-sm font-medium">More options: specific room, billing, email, notes</summary>
          <div className="mt-3 flex flex-col gap-3">
            <Field label="Specific room" hint="Leave empty to let StayOps assign one. Choosing a room promises it to the guest.">
              {(p) => (
                <Select {...p} value={form.roomId} onChange={(e) => set('roomId', e.target.value)} disabled={!roomOptions.length}>
                  <option value="">Assign automatically</option>
                  {roomOptions.map((r) => (
                    <option key={r.id} value={r.id}>
                      Room {r.number}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Who pays">
                {(p) => (
                  <Select {...p} value={form.payerType} onChange={(e) => set('payerType', e.target.value)}>
                    <option value="guest">Guest</option>
                    <option value="company">Company</option>
                    <option value="agent">Agent</option>
                  </Select>
                )}
              </Field>
              {form.payerType !== 'guest' && (
                <Field label="Company">
                  {(p) => (
                    <Select {...p} value={form.companyId} onChange={(e) => set('companyId', e.target.value)}>
                      <option value="">Choose</option>
                      {catalog.data?.companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              )}
            </div>
            <Field label="Email" error={fieldError(create.error, 'guest.email')}>
              {(p) => <Input {...p} type="email" autoComplete="off" value={form.email} onChange={(e) => set('email', e.target.value)} />}
            </Field>
            <Field label="How they found us">{(p) => <Input {...p} value={form.leadSource} onChange={(e) => set('leadSource', e.target.value)} />}</Field>
            <Field label="Notes">{(p) => <Textarea {...p} value={form.notes} onChange={(e) => set('notes', e.target.value)} />}</Field>
          </div>
        </details>
      </form>
    </Drawer>
  );
}
