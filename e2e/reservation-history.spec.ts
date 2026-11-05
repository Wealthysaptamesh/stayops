import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

/** A case keeps what it recorded when the booking changes, and the Today board and the exceptions page agree. */
const site = 'http://localhost:3001';

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

test.describe('reservation history', () => {
  test('an extra payment still reads as one after its booking is cancelled, the same way on both screens', async ({ page }) => {
    const guest = `History Twice ${Date.now()}`;
    // The seed prices about 130 days ahead of the day it runs, so the stay is set from today, not as a fixed date.
    const checkIn = addDays(new Date().toISOString().slice(0, 10), 102);
    const checkOut = addDays(checkIn, 1);
    const search = await (await page.request.get(`${site}/api/public/search?checkIn=${checkIn}&checkOut=${checkOut}&adults=2&children=0`)).json();
    const offer = search.offers[0];
    const quote = await (await page.request.post(`${site}/api/public/quotes`, { data: { productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn, checkOut, adults: 2, children: 0 } })).json();
    const booking = await (await page.request.post(`${site}/api/public/bookings`, { data: { quoteId: quote.id, guest: { fullName: guest, phone: '+91 90000 00051', email: 'history@example.com' } } })).json();
    for (let i = 0; i < 2; i++) expect((await page.request.post(`${site}/api/public/simulator/pay`, { data: { paymentIntentId: booking.paymentIntentId, outcome: 'captured' } })).ok()).toBeTruthy();
    const { reservationCode: code } = await (await page.request.get(`${site}/api/public/bookings/${booking.paymentIntentId}`)).json();

    await signIn(page, 'manager');
    await page.goto(`/reservations?search=${code}`);
    await page.getByRole('link', { name: guest }).first().click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('dialog').getByLabel('Reason').fill('Guest called to cancel');
    await page.getByRole('button', { name: 'Cancel reservation' }).click();
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);

    await page.goto('/operations/exceptions');
    const card = page.locator('section').filter({ hasText: guest });
    await expect(card).toHaveCount(1);
    await expect(card.getByRole('heading', { name: 'Extra payment to refund' })).toBeVisible();
    await expect(card.getByRole('link', { name: code })).toBeVisible();
    await expect(card.getByText('(now cancelled)')).toBeVisible();
    await expect(card.getByText(/since been cancelled, so do not tell the guest they are booked/)).toBeVisible();
    await expect(card.getByText('The guest is booked as normal')).toHaveCount(0);

    await page.goto('/today');
    const item = page.getByRole('listitem').filter({ hasText: `${code} was cancelled after this payment. Refund the extra payment` });
    await expect(item).toHaveCount(1);
    await expect(item.getByText('Extra payment to refund', { exact: true })).toBeVisible();
    await expect(page.getByText(`${code} is booked and paid`)).toHaveCount(0);
  });
});
