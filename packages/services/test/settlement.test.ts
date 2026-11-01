import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { listSettlements, openReceivables, recordSettlement } from '../src/settlements';
import { activateConnection, addChannelMapping, createConnection, ingestChannelEvent } from '../src/distribution';
import { getFolio } from '../src/folio';
import { ledgerBalances, trialBalance } from '../src/ledger';
import { checkIn, checkOut } from '../src/stay';
import { getReservation } from '../src/reservations';
import { schema, withTenant } from '@stayops/db';
import { eq } from 'drizzle-orm';

afterAll(closeTestDb);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

/** An OTA stay checked out, leaving ₹10,000 owed by the OTA. Nightly rate and 12% synthetic tax chosen to make that exact. */
async function otaReceivable(h: TestHotel, connectionId: string, externalId: string) {
  const nightlyMinor = 892_858; // Grossing up to ₹10,000.01 at 12% would not be exact, so the test reads the real figure.
  await ingestChannelEvent(h.ctx, { connectionId, eventKey: key(), externalReservationId: externalId, sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 1, children: 0, guestName: 'OTA Guest', nightlyMinor } });
  const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.externalRef, externalId)));
  const detail = await getReservation(h.ctx, r!.id);
  await checkIn(h.ctx, { reservationId: r!.id, expectedVersion: detail.version, canOverride: false });
  const inHouse = await getReservation(h.ctx, r!.id);
  await checkOut(h.ctx, { reservationId: r!.id, expectedVersion: inHouse.version, disposition: 'transfer_to_ar', departure: '2026-11-03' });
  const folioId = detail.folioIds[0] as string;
  const folio = await getFolio(h.ctx, folioId);
  return { folioId, owedMinor: folio.balanceMinor };
}

async function connected(h: TestHotel) {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
  await activateConnection(h.ctx, c.id);
  return c.id;
}

describe('T12 OTA settlement', () => {
  it('splits what the OTA paid into bank and commission, and clears the receivable', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { folioId, owedMinor } = await otaReceivable(h, c, 'S-1');
    const commissionMinor = 150_000;
    await recordSettlement(h.ctx, {
      propertyId: h.propertyId,
      payerType: 'ota',
      payerName: 'Simulated OTA',
      reference: 'REMIT-1',
      receivedMinor: owedMinor - commissionMinor,
      commissionMinor,
      receivedOn: '2026-11-10',
      matches: [{ folioId, amountMinor: owedMinor }],
      idempotencyKey: key(),
    });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1010']).toBe(owedMinor - commissionMinor);
    expect(ledger['5000']).toBe(commissionMinor);
    expect(ledger['1120'] ?? 0).toBe(0);
    expect(ledger['1025'] ?? 0).toBe(0);
    expect(ledger['2100'] ?? 0).toBe(0);
    expect((await getFolio(h.ctx, folioId)).balanceMinor).toBe(0);
    const tb = await trialBalance(h.ctx, h.propertyId);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
  });

  it('the TRD example: ₹8,500 cash plus ₹1,500 commission clears ₹10,000 of receivable', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const c = await connected(h);
    const a = await otaReceivable(h, c, 'S-2');
    // Partial match against the larger receivable, so the figures are exactly the ones in the specification.
    await recordSettlement(h.ctx, { propertyId: h.propertyId, payerType: 'ota', payerName: 'Sim', reference: 'REMIT-2', receivedMinor: 850_000, commissionMinor: 150_000, receivedOn: '2026-11-10', matches: [{ folioId: a.folioId, amountMinor: 1_000_000 }], idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1010']).toBe(850_000);
    expect(ledger['5000']).toBe(150_000);
    expect(ledger['1120']).toBe(a.owedMinor - 1_000_000);
    expect((await getFolio(h.ctx, a.folioId)).balanceMinor).toBe(a.owedMinor - 1_000_000);
  });

  it('refuses a settlement whose figures do not add up', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { folioId, owedMinor } = await otaReceivable(h, c, 'S-3');
    await expect(code(recordSettlement(h.ctx, { propertyId: h.propertyId, payerType: 'ota', payerName: 'Sim', reference: 'R', receivedMinor: 100, commissionMinor: 0, receivedOn: '2026-11-10', matches: [{ folioId, amountMinor: owedMinor }], idempotencyKey: key() }))).resolves.toBe('settlement_mismatch');
  });

  it('refuses to clear more than a bill owes', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { folioId, owedMinor } = await otaReceivable(h, c, 'S-4');
    await expect(code(recordSettlement(h.ctx, { propertyId: h.propertyId, payerType: 'ota', payerName: 'Sim', reference: 'R', receivedMinor: owedMinor + 1, commissionMinor: 0, receivedOn: '2026-11-10', matches: [{ folioId, amountMinor: owedMinor + 1 }], idempotencyKey: key() }))).resolves.toBe('match_exceeds_balance');
  });

  it('refuses to match a bill owed by someone else', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { createReservation } = await import('../src/reservations');
    const guest = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-20', checkOut: '2026-11-21', adults: 1, children: 0 }], idempotencyKey: key() });
    await expect(code(recordSettlement(h.ctx, { propertyId: h.propertyId, payerType: 'ota', payerName: 'Sim', reference: 'R', receivedMinor: 100, commissionMinor: 0, receivedOn: '2026-11-10', matches: [{ folioId: guest.folioId, amountMinor: 100 }], idempotencyKey: key() }))).resolves.toBe('wrong_payer');
  });

  it('the same remittance reference cannot be recorded twice, and a replay is harmless', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { folioId, owedMinor } = await otaReceivable(h, c, 'S-5');
    const body = { propertyId: h.propertyId, payerType: 'ota' as const, payerName: 'Sim', reference: 'REMIT-5', receivedMinor: 100_000, commissionMinor: 0, receivedOn: '2026-11-10', matches: [{ folioId, amountMinor: 100_000 }], idempotencyKey: key() };
    await recordSettlement(h.ctx, body);
    await recordSettlement(h.ctx, body);
    expect((await getFolio(h.ctx, folioId)).balanceMinor).toBe(owedMinor - 100_000);
    await expect(code(recordSettlement(h.ctx, { ...body, idempotencyKey: key() }))).resolves.toBe('duplicate_settlement');
    expect(await listSettlements(h.ctx, h.propertyId)).toHaveLength(1);
  });

  it('lists what each payer still owes, to reconcile against a remittance', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { folioId, owedMinor } = await otaReceivable(h, c, 'S-6');
    const open = await openReceivables(h.ctx, { propertyId: h.propertyId, payerType: 'ota' });
    expect(open[0]).toMatchObject({ folioId, balanceMinor: owedMinor, externalRef: 'S-6', guestName: 'OTA Guest' });
  });
});
