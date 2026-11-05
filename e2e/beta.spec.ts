import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

/** Regressions from the beta test of 4 November 2026. See docs/beta/2026-11-04-beta-test-report.md. */
const site = 'http://localhost:3001';

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

test.describe('collecting a payment', () => {
  test('shows what is still to pay, asks before keeping extra money, and refuses an absurd amount', async ({ page }) => {
    const guest = `Beta Drawer ${Date.now()}`;
    await signIn(page, 'reception');
    await page.goto('/today');
    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await expect(drawer).toBeVisible();
    // Two nights from today: money is owed, and none of it is charged yet.
    await drawer.getByLabel('Check-out').fill(addDays(await drawer.getByLabel('Check-in').inputValue(), 2));
    await expect(drawer.getByText(/Includes .* tax/)).toBeVisible();
    await drawer.getByLabel('Guest name').fill(guest);
    await drawer.getByRole('button', { name: 'Create booking' }).click();
    await expect(page.getByRole('heading', { name: guest })).toBeVisible();

    await page.getByRole('button', { name: 'Collect payment' }).click();
    const payment = page.getByRole('dialog', { name: 'Collect payment' });
    const owedText = await payment.getByText(/^Still to pay ₹/).innerText();
    const owed = Number((/₹([\d,]+\.\d\d)/.exec(owedText)?.[1] ?? '0').replace(/,/g, ''));
    expect(owed).toBeGreaterThan(0);
    await expect(payment.getByText('Balance due ₹0.00')).toHaveCount(0);
    expect(Number(await payment.getByLabel('Amount').inputValue())).toBe(owed);
    await expect(payment.getByText('This includes nights that are not charged yet.')).toBeVisible();

    await payment.getByLabel('Amount').fill(String(owed + 1000));
    await expect(payment.getByText(/more than the guest owes/)).toBeVisible();
    await expect(payment.getByRole('button', { name: 'Record payment' })).toBeDisabled();
    await payment.getByLabel(/Keep the extra/).check();
    await expect(payment.getByRole('button', { name: 'Record payment' })).toBeEnabled();

    await payment.getByLabel('Amount').fill('10000000000000');
    await expect(payment.getByText(/at most ₹1,00,00,000/)).toBeVisible();
    await expect(payment.getByRole('button', { name: 'Record payment' })).toBeDisabled();

    await payment.getByLabel('Amount').fill(String(owed));
    await payment.getByLabel('Reference').fill('UTR-BETA');
    await payment.getByRole('button', { name: 'Record payment' }).click();
    await expect(page.getByRole('cell', { name: 'UTR-BETA' })).toBeVisible();
  });
});

test.describe('an extra payment from a booked guest', () => {
  test('reads as a refund for a booked guest, not as a guest without a room', async ({ page }) => {
    const guest = `Beta Twice ${Date.now()}`;
    // The seed prices about 130 days ahead of the day it runs, so the stay is set from today, not as a fixed date.
    const checkIn = addDays(new Date().toISOString().slice(0, 10), 100);
    const checkOut = addDays(checkIn, 1);
    const search = await (await page.request.get(`${site}/api/public/search?checkIn=${checkIn}&checkOut=${checkOut}&adults=2&children=0`)).json();
    const offer = search.offers[0];
    const quote = await (await page.request.post(`${site}/api/public/quotes`, { data: { productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn, checkOut, adults: 2, children: 0 } })).json();
    const booking = await (await page.request.post(`${site}/api/public/bookings`, { data: { quoteId: quote.id, guest: { fullName: guest, phone: '+91 90000 00050', email: 'twice@example.com' } } })).json();
    // The simulator names a new payment each time, as a gateway would when a guest really pays twice.
    for (let i = 0; i < 2; i++) expect((await page.request.post(`${site}/api/public/simulator/pay`, { data: { paymentIntentId: booking.paymentIntentId, outcome: 'captured' } })).ok()).toBeTruthy();
    const status = await (await page.request.get(`${site}/api/public/bookings/${booking.paymentIntentId}`)).json();
    expect(status.state).toBe('confirmed');

    await signIn(page, 'manager');
    await page.goto('/operations/exceptions');
    const card = page.locator('section').filter({ hasText: guest });
    await expect(card).toHaveCount(1);
    await expect(card.getByRole('heading', { name: 'Extra payment to refund' })).toBeVisible();
    await expect(card.getByText('The guest is booked as normal')).toBeVisible();
    await expect(card.getByRole('link', { name: status.reservationCode })).toBeVisible();
    await expect(card.getByText(/not been told they are booked/)).toHaveCount(0);

    await page.goto('/today');
    await expect(page.getByText(`${status.reservationCode} is booked and paid. Refund the extra payment`)).toBeVisible();
  });
});
