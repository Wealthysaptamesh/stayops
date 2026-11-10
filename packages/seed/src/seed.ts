import { randomUUID } from 'node:crypto';
import { SimulatedChannelAdapter, SimulatedPaymentGateway } from '@stayops/adapters';
import { schema, withTenant, type Database } from '@stayops/db';
import { addDays, businessDateFor, dayOfWeek, FixedClock, type Role } from '@stayops/domain';
import * as s from '@stayops/services';
import type pg from 'pg';

export interface SeedInput {
  db: Database;
  admin: pg.Pool;
  clock: FixedClock;
  now: Date;
}

export interface SeedResult {
  hotel: { tenantId: string; propertyId: string; siteId: string };
  secondTenant: { tenantId: string; propertyId: string };
  businessDate: string;
  summary: { reservations: number; days: number };
}

const IST_OFFSET_MINUTES = 330;
const SYNTHETIC_TAX_LABEL = 'Synthetic demo rate. Replace with an accountant-approved rule before any real use.';

/** Deterministic, so a reseed produces the same shape of data. */
function prng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const istInstant = (date: string, hour: number) => new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour, -IST_OFFSET_MINUTES));

const GUEST_NAMES = ['Aarav Mehta', 'Diya Reddy', 'Vihaan Gupta', 'Ananya Pillai', 'Reyansh Verma', 'Saanvi Menon', 'Advait Kulkarni', 'Ishaan Chawla', 'Kavya Rao', 'Rudra Banerjee', 'Myra Thomas', 'Aditya Saxena', 'Pari Deshmukh', 'Krishna Iyengar', 'Tara Fernandes', 'Vivaan Malhotra', 'Riya Dutta', 'Arnav Shetty', 'Nisha Gill', 'Sameer Khanna', 'Zoya Ansari', 'Harsh Agarwal', 'Leela Nambiar', 'Yash Solanki'];

async function createUser(admin: pg.Pool, tenantId: string, subject: string, displayName: string, grants: Array<{ propertyId: string; role: Role }>): Promise<{ userId: string; membershipId: string }> {
  const email = `${subject.replace(':', '.')}@example.test`;
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, email, displayName]);
  const userId = (users[0] as { id: string }).id;
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [tenantId, userId]);
  const membershipId = (members[0] as { id: string }).id;
  for (const g of grants) await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [tenantId, membershipId, g.propertyId, g.role]);
  return { userId, membershipId };
}

interface RoomTypeSpec {
  code: string;
  name: string;
  description: string;
  rooms: string[];
  rateMinor: number;
  baseOccupancy: number;
  maxOccupancy: number;
}

interface Stay {
  reservationId: string;
  folioId: string;
  checkIn: string;
  checkOut: string;
  payer: 'guest' | 'company' | 'ota';
}

async function addHotelConfig(ctx: s.Ctx, propertyId: string, specs: RoomTypeSpec[], from: string) {
  await s.addTaxRule(ctx, { propertyId, category: 'room', label: SYNTHETIC_TAX_LABEL, effectiveFrom: '2020-01-01', inclusive: false, maxRateMinor: 750_000, components: [{ code: 'CGST', rateBp: 600 }, { code: 'SGST', rateBp: 600 }] });
  await s.addTaxRule(ctx, { propertyId, category: 'room', label: SYNTHETIC_TAX_LABEL, effectiveFrom: '2020-01-01', inclusive: false, minRateMinor: 750_001, components: [{ code: 'CGST', rateBp: 900 }, { code: 'SGST', rateBp: 900 }] });
  await s.addTaxRule(ctx, { propertyId, category: 'addon', label: SYNTHETIC_TAX_LABEL, effectiveFrom: '2020-01-01', inclusive: false, components: [{ code: 'CGST', rateBp: 900 }, { code: 'SGST', rateBp: 900 }] });
  const [planId, corpId] = await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [bar] = await tx.insert(schema.ratePlans).values({ tenantId: ctx.tenantId, propertyId, code: 'BAR', name: 'Best available rate' }).returning({ id: schema.ratePlans.id });
    const [corp] = await tx.insert(schema.ratePlans).values({ tenantId: ctx.tenantId, propertyId, code: 'CORP', name: 'Corporate contract', kind: 'corporate', protected: true }).returning({ id: schema.ratePlans.id });
    return [bar?.id as string, corp?.id as string];
  });
  const types: Record<string, { id: string; productId: string; roomIds: string[]; rateMinor: number }> = {};
  let sort = 0;
  for (const spec of specs) {
    const created = await s.addRoomType(ctx, { propertyId, code: spec.code, name: spec.name, description: spec.description, rooms: spec.rooms, baseOccupancy: spec.baseOccupancy, maxOccupancy: spec.maxOccupancy, sortOrder: sort++ });
    types[spec.code] = { ...created, rateMinor: spec.rateMinor };
    for (let i = 0; i < 150; i++) {
      const date = addDays(from, i);
      const weekend = [5, 6].includes(dayOfWeek(date));
      const amount = Math.round((spec.rateMinor * (weekend ? 115 : 100)) / 100 / 100) * 100;
      await s.setRateRange(ctx, { propertyId, roomTypeId: created.id, ratePlanId: planId, from: date, days: 1, amountMinor: amount });
    }
    await s.setRateRange(ctx, { propertyId, roomTypeId: created.id, ratePlanId: corpId, from, days: 150, amountMinor: Math.round((spec.rateMinor * 85) / 100 / 100) * 100 });
    await s.setGuardrail(ctx, { propertyId, roomTypeId: created.id, ratePlanId: planId, floorMinor: Math.round(spec.rateMinor * 0.7), ceilingMinor: spec.rateMinor * 2 });
    await s.setOccupancySupplement(ctx, { roomTypeId: created.id, ratePlanId: planId, extraAdultMinor: 80_000, extraChildMinor: 40_000 });
  }
  return { planId, corpId, types };
}

export async function seedDemo(input: SeedInput): Promise<SeedResult> {
  const { db, admin, clock, now } = input;
  const today = businessDateFor(now, 'Asia/Kolkata', '04:00');
  const HISTORY_DAYS = 14;
  const start = addDays(today, -HISTORY_DAYS);
  clock.set(istInstant(start, 10));
  const random = prng(20261031);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  let guestIndex = 0;
  const nextGuest = () => GUEST_NAMES[guestIndex++ % GUEST_NAMES.length] as string;

  // --- Tenant, property and people ---
  const { rows: tenantRows } = await admin.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ('The Saffron Courtyard (synthetic demo)') RETURNING id`);
  const tenantId = (tenantRows[0] as { id: string }).id;
  const base = s.makeCtx({ db, clock }, tenantId, 'system:seed');
  const propertyId = await s.createProperty(base, { name: 'The Saffron Courtyard', legalName: 'Saffron Courtyard Hospitality (synthetic demo)', businessDate: start, address: 'Civil Lines, Jaipur, Rajasthan (synthetic address)' });

  const people = await Promise.all([
    createUser(admin, tenantId, 'demo:owner', 'Anaya Kapoor', [{ propertyId, role: 'owner' }]),
    createUser(admin, tenantId, 'demo:manager', 'Meera Joshi', [{ propertyId, role: 'manager' }]),
    createUser(admin, tenantId, 'demo:reception', 'Arjun Nair', [{ propertyId, role: 'reception' }]),
    createUser(admin, tenantId, 'demo:housekeeper', 'Sunita Devi', [{ propertyId, role: 'housekeeper' }]),
    createUser(admin, tenantId, 'demo:revenue', 'Kabir Sethi', [{ propertyId, role: 'revenue' }]),
    createUser(admin, tenantId, 'demo:accountant', 'Neha Bansal', [{ propertyId, role: 'accountant' }]),
  ]);
  const [, manager, reception, housekeeper, , accountant] = people;
  const managerCtx = s.makeCtx({ db, clock }, tenantId, `user:${manager.userId}`);
  const desk = s.makeCtx({ db, clock }, tenantId, `user:${reception.userId}`);
  const hk = s.makeCtx({ db, clock }, tenantId, `user:${housekeeper.userId}`);
  const web = s.makeCtx({ db, clock }, tenantId, 'guest:website');

  const { planId, corpId, types } = await addHotelConfig(base, propertyId, [
    { code: 'STD', name: 'Courtyard Standard', description: 'A quiet room facing the inner courtyard, with a queen bed and a writing desk.', rooms: ['101', '102', '103', '104', '105', '106', '107', '108'], rateMinor: 280_000, baseOccupancy: 2, maxOccupancy: 3 },
    { code: 'DLX', name: 'Garden Deluxe', description: 'A larger room overlooking the neem garden, with a king bed and a seating corner.', rooms: ['201', '202', '203', '204', '205', '206', '207', '208'], rateMinor: 380_000, baseOccupancy: 2, maxOccupancy: 3 },
    { code: 'PRM', name: 'Haveli Premier', description: 'A corner room with a jharokha window seat and a soaking tub.', rooms: ['301', '302', '303', '304'], rateMinor: 520_000, baseOccupancy: 2, maxOccupancy: 3 },
    { code: 'FAM', name: 'Terrace Room', description: 'Terrace-level rooms that connect in pairs for families. Sold singly, in pairs, or as the whole floor.', rooms: ['401', '402', '403', '404'], rateMinor: 450_000, baseOccupancy: 2, maxOccupancy: 3 },
  ], start);

  // Linked inventory fixture on the terrace floor only. These rooms stay out of pooled OTA mappings.
  const [r401, r402, r403, r404] = types.FAM?.roomIds as [string, string, string, string];
  await s.setLinkedInventoryEnabled(base, { propertyId, enabled: true });
  const linked = (code: string, name: string, roomIds: string[], kind: 'fixed_combination' | 'buyout' = 'fixed_combination') => s.addLinkedProduct(base, { propertyId, code, name, kind, roomIds });
  await linked('401', 'Terrace Room 401', [r401]);
  await linked('402', 'Terrace Room 402', [r402]);
  await linked('403', 'Terrace Room 403', [r403]);
  await linked('404', 'Terrace Room 404', [r404]);
  const familyPair = await linked('401+402', 'Family Pair 401 and 402', [r401, r402]);
  await linked('403+404', 'Family Pair 403 and 404', [r403, r404]);
  await linked('TERRACE', 'Whole Terrace Floor', [r401, r402, r403, r404], 'buyout');

  const company = await s.createCompany(base, { name: 'Meridian Logistics Pvt Ltd (synthetic)', kind: 'company', creditLimitMinor: 50_000_000 });

  const connection = await s.createConnection(base, { propertyId, provider: 'simulator', displayName: 'Simulated OTA (not a real channel)' });
  await s.addChannelMapping(base, { connectionId: connection.id, roomTypeId: types.STD?.id as string, ratePlanId: planId, productId: types.STD?.productId as string, externalRoomId: 'SIM-STD', externalRateId: 'SIM-BAR' });
  await s.addChannelMapping(base, { connectionId: connection.id, roomTypeId: types.DLX?.id as string, ratePlanId: planId, productId: types.DLX?.productId as string, externalRoomId: 'SIM-DLX', externalRateId: 'SIM-BAR' });
  await s.activateConnection(base, connection.id);
  const channel = new SimulatedChannelAdapter();

  const gateway = new SimulatedPaymentGateway(process.env.SIMULATOR_PAYMENT_SECRET ?? 'test-simulator-secret');
  const site = await s.createSite(base, {
    propertyId,
    slug: 'saffron-courtyard',
    merchantRef: 'simulated-merchant-saffron',
    content: {
      heading: 'The Saffron Courtyard',
      tagline: 'A quiet haveli-style stay in the Civil Lines of Jaipur',
      about: 'A demonstration hotel with synthetic content. Twenty-four rooms arranged around a shaded courtyard and a neem garden, with a terrace floor that opens up for families and small gatherings.',
      address: 'Civil Lines, Jaipur, Rajasthan (synthetic address)',
      phone: '+91 00000 00000',
      email: 'stay@saffron-courtyard.example.test',
      policies: 'Check-in from 2 pm, check-out by 11 am. Demonstration policy: free cancellation up to 48 hours before arrival. This is a synthetic hotel and no stay will be provided.',
      amenities: ['Courtyard breakfast', 'Neem garden', 'Wi-Fi', 'Airport transfer on request', 'Laundry', 'Connecting family rooms'],
      primaryColor: '#174D40',
    },
  });
  await s.addSiteDomain(base, { siteId: site.id, host: 'localhost:3001', verified: true });
  await s.addSiteDomain(base, { siteId: site.id, host: 'saffron.localhost:3001', verified: true });
  // The shared booking host, where every hotel has its own path (apps/hotel-web/src/lib/site-route.ts).
  await s.addSiteDomain(base, { siteId: site.id, host: 'book.localhost:3001/saffron', verified: true });
  await s.publishSite(base, { siteId: site.id, version: 1 });

  const stays: Stay[] = [];

  const bookDirect = async (source: 'walk_in' | 'phone' | 'whatsapp', type: string, checkIn: string, checkOut: string): Promise<Stay | null> => {
    try {
      const r = await s.createReservation(desk, {
        propertyId,
        source,
        guest: { fullName: nextGuest(), phone: `+91 90000 ${String(int(10000, 99999))}` },
        leadSource: pick(['Returning guest', 'Google Maps', 'Friend referral', 'Hotel signboard']),
        items: [{ productId: types[type]?.productId as string, ratePlanId: planId, checkIn, checkOut, adults: int(1, 2), children: 0 }],
        idempotencyKey: randomUUID(),
      });
      const stay: Stay = { reservationId: r.reservationId, folioId: r.folioId, checkIn, checkOut, payer: 'guest' };
      stays.push(stay);
      return stay;
    } catch (err) {
      if (err instanceof s.DomainError) return null;
      throw err;
    }
  };

  const bookCorporate = async (type: string, checkIn: string, checkOut: string): Promise<Stay | null> => {
    try {
      const r = await s.createReservation(desk, {
        propertyId,
        source: 'corporate',
        guest: { fullName: nextGuest() },
        payerType: 'company',
        companyId: company.id,
        items: [{ productId: types[type]?.productId as string, ratePlanId: corpId, checkIn, checkOut, adults: 1, children: 0 }],
        idempotencyKey: randomUUID(),
      });
      const stay: Stay = { reservationId: r.reservationId, folioId: r.folioId, checkIn, checkOut, payer: 'company' };
      stays.push(stay);
      return stay;
    } catch (err) {
      if (err instanceof s.DomainError) return null;
      throw err;
    }
  };

  let otaCounter = 1000;
  const bookOta = async (type: 'STD' | 'DLX', checkIn: string, checkOut: string): Promise<Stay | null> => {
    const externalReservationId = `SIM-${otaCounter++}`;
    const ingested = await s.ingestChannelEvent(base, {
      connectionId: connection.id,
      eventKey: randomUUID(),
      externalReservationId,
      sourceRevision: 1,
      kind: 'new',
      stay: { externalRoomId: `SIM-${type}`, externalRateId: 'SIM-BAR', checkIn, checkOut, adults: 2, children: 0, guestName: nextGuest(), nightlyMinor: types[type]?.rateMinor as number },
    });
    if (!ingested.reservationId) return null;
    const detail = await s.getReservation(base, ingested.reservationId);
    if (detail.allocationStatus !== 'allocated') {
      // History should not leave stale cases open. The one deliberate oversale is created on the demo day.
      const open = await s.listExceptions(base, { propertyId, status: 'open' });
      const exception = open.find((e) => e.reservationId === ingested.reservationId);
      if (exception) await s.resolveException(managerCtx, { exceptionId: exception.id, action: 'cancel_reservation', note: 'Synthetic history: guest moved to another hotel with the OTA' });
      return null;
    }
    const stay: Stay = { reservationId: ingested.reservationId, folioId: detail.folioIds[0] as string, checkIn, checkOut, payer: 'ota' };
    stays.push(stay);
    return stay;
  };

  const bookWebsite = async (type: string, checkIn: string, checkOut: string): Promise<Stay | null> => {
    try {
      const quote = await s.createQuote(web, { propertyId, productId: types[type]?.productId as string, ratePlanId: planId, checkIn, checkOut, adults: 2, children: 0 });
      const started = await s.startDirectBooking(web, { siteId: site.id, quoteId: quote.id, guest: { fullName: nextGuest(), email: 'guest@example.test', phone: '+91 90000 00000' }, gateway });
      await s.handlePaymentEvent(web, { type: 'payment.captured', providerPaymentId: `pay_seed_${randomUUID()}`, providerOrderId: started.providerOrderId, merchantRef: started.merchantRef, amountMinor: started.amountMinor, currency: started.currency });
      const session = `seed-${randomUUID()}`;
      for (const kind of ['session', 'search', 'results', 'checkout'] as const) await s.recordWebEvent(web, { siteId: site.id, sessionId: session, kind, consent: true, campaign: { source: pick(['google', 'instagram', 'direct']) } });
      const status = await s.getBookingStatus(web, started.paymentIntentId);
      await s.recordWebEvent(web, { siteId: site.id, sessionId: session, kind: 'booking', consent: true, bookingRef: status.reservationCode as string });
      const reservationId = await withTenant(db, tenantId, async (tx) => (await tx.select({ id: schema.reservations.id }).from(schema.reservations).where(s.eqCode(status.reservationCode as string)))[0]?.id as string);
      const detail = await s.getReservation(base, reservationId);
      const stay: Stay = { reservationId, folioId: detail.folioIds[0] as string, checkIn, checkOut, payer: 'guest' };
      stays.push(stay);
      return stay;
    } catch (err) {
      if (err instanceof s.DomainError) return null;
      throw err;
    }
  };

  const checkInStay = async (stay: Stay) => {
    const d = await s.getReservation(desk, stay.reservationId);
    if (d.status === 'confirmed') await s.checkIn(desk, { reservationId: stay.reservationId, expectedVersion: d.version, canOverride: false });
  };

  const checkOutStay = async (stay: Stay, date: string, method: 'cash' | 'upi' | 'card_terminal' | 'bank_transfer') => {
    const preview = await s.checkoutPreview(desk, stay.reservationId, date);
    if (stay.payer === 'guest' && preview.balanceDueMinor > 0) {
      await s.collectPayment(desk, { folioId: stay.folioId, method, amountMinor: preview.balanceDueMinor, reference: method === 'cash' ? undefined : `DEMO-${int(100000, 999999)}`, idempotencyKey: randomUUID() });
    }
    const d = await s.getReservation(desk, stay.reservationId);
    await s.checkOut(desk, { reservationId: stay.reservationId, expectedVersion: d.version, disposition: stay.payer === 'guest' ? 'settled' : 'transfer_to_ar', departure: date });
  };

  const turnRooms = async () => {
    const tasks = await s.listTasks(hk, { propertyId });
    for (const task of tasks) {
      const assigned = task.status === 'dirty' ? await s.assignTask(managerCtx, { taskId: task.id, expectedVersion: task.version, assigneeMembershipId: housekeeper.membershipId, assigneeLabel: 'Sunita Devi' }) : task;
      await s.acknowledgeTask(hk, { taskId: task.id });
      const v1 = (await s.listTasks(hk, { propertyId })).find((t) => t.id === task.id)?.version ?? assigned.version;
      const cleaning = await s.transitionTask(hk, { taskId: task.id, expectedVersion: v1, status: 'cleaning', canInspect: false });
      const clean = await s.transitionTask(hk, { taskId: task.id, expectedVersion: cleaning.version, status: 'clean', canInspect: false });
      await s.transitionTask(managerCtx, { taskId: task.id, expectedVersion: clean.version, status: 'inspected', canInspect: true });
    }
  };

  const drainChannels = async () => {
    await s.processOutbox(base, propertyId, 500);
    await s.dispatchPublications(base, propertyId, () => channel, 200);
  };

  // --- History: real operations, one business day at a time, ending in a real close ---
  const methods = ['upi', 'upi', 'cash', 'card_terminal', 'bank_transfer'] as const;
  for (let i = 0; i < HISTORY_DAYS; i++) {
    const date = addDays(start, i);
    clock.set(istInstant(date, 10));
    const shift = await s.openShift(desk, { propertyId, openingFloatMinor: 500_000 });

    for (const stay of stays.filter((x) => x.checkOut === date)) {
      const d = await s.getReservation(desk, stay.reservationId);
      if (d.status === 'checked_in') await checkOutStay(stay, date, pick(methods));
    }
    await turnRooms();
    clock.set(istInstant(date, 14));

    // Guaranteed fixtures that must be in place for the demo day.
    if (i === HISTORY_DAYS - 3) {
      await bookCorporate('DLX', date, addDays(date, 2));
      await bookOta('STD', date, addDays(date, 2));
    }
    if (i === HISTORY_DAYS - 2) {
      await bookDirect('walk_in', 'STD', date, addDays(date, 2));
      await bookCorporate('STD', date, addDays(date, 2));
    }

    const newBookings = int(5, 8);
    for (let n = 0; n < newBookings; n++) {
      const offset = pick([0, 0, 0, 1, 1, 2, 3, 5]);
      const checkIn = addDays(date, offset);
      const checkOut = addDays(checkIn, pick([1, 1, 2, 2, 3, 4]));
      const type = pick(['STD', 'STD', 'DLX', 'DLX', 'PRM'] as const);
      const roll = random();
      if (roll < 0.25 && type !== 'PRM') await bookOta(type, checkIn, checkOut);
      else if (roll < 0.4) await bookWebsite(type, checkIn, checkOut);
      else if (roll < 0.5) await bookCorporate(type, checkIn, checkOut);
      else await bookDirect(pick(['walk_in', 'phone', 'phone', 'whatsapp'] as const), type, checkIn, checkOut);
    }

    if (i === 6) {
      const pair = await s.createReservation(desk, { propertyId, source: 'phone', guest: { fullName: nextGuest() }, items: [{ productId: familyPair, ratePlanId: planId, checkIn: date, checkOut: addDays(date, 2), adults: 4, children: 0 }], idempotencyKey: randomUUID() }).catch(() => null);
      if (pair) stays.push({ reservationId: pair.reservationId, folioId: pair.folioId, checkIn: date, checkOut: addDays(date, 2), payer: 'guest' });
    }

    const arrivals = stays.filter((x) => x.checkIn === date);
    for (const [index, stay] of arrivals.entries()) {
      const d = await s.getReservation(desk, stay.reservationId);
      if (d.status !== 'confirmed') continue;
      if (i === 4 && index === 0) {
        await s.cancelReservation(desk, { reservationId: stay.reservationId, expectedVersion: d.version, reason: 'Guest did not arrive', noShow: true });
      } else if (i === 8 && index === 0) {
        await s.cancelReservation(desk, { reservationId: stay.reservationId, expectedVersion: d.version, reason: 'Guest changed travel plans' });
      } else {
        await checkInStay(stay);
      }
    }
    await turnRooms();

    const inHouse = stays.filter((x) => x.checkIn <= date && date < x.checkOut);
    for (const stay of inHouse.slice(0, 3)) {
      const d = await s.getReservation(desk, stay.reservationId);
      if (d.status === 'checked_in') {
        await s.postAddon(desk, { folioId: stay.folioId, sourceLineId: randomUUID(), description: pick(['Laundry', 'In-room dining', 'Airport transfer', 'Courtyard dinner']), netMinor: pick([25_000, 45_000, 80_000, 120_000]), serviceDate: date });
      }
    }

    const expense = await s.createExpense(managerCtx, { propertyId, category: pick(['Utilities', 'Supplies', 'Repairs', 'Laundry service']), description: pick(['Diesel for generator', 'Guest amenities', 'Plumber visit', 'Linen service']), vendorName: 'Synthetic Vendor', netMinor: int(8, 40) * 10_000, paidVia: pick(['bank', 'payable'] as const) });
    await s.decideExpense(managerCtx, { expenseId: expense.id, approve: true });

    const closing = await withTenant(db, tenantId, async (tx) => s.expectedCash(tx, desk, shift.id, 500_000));
    await s.closeShift(desk, { shiftId: shift.id, countedMinor: Math.max(0, closing) });

    await drainChannels();
    clock.set(istInstant(date, 23));
    const checks = await s.getCloseChecks(managerCtx, propertyId);
    const waivers = Object.fromEntries(checks.filter((c) => c.severity === 'warning').map((c) => [c.code, 'Synthetic history: recorded while generating demo data']));
    await s.runDayClose(managerCtx, { propertyId, businessDate: date, waivers });
  }

  // --- The demo day ---
  clock.set(istInstant(today, 9));
  const deskShift = await s.openShift(desk, { propertyId, openingFloatMinor: 500_000 });
  void deskShift;

  // Departures today come from the guaranteed fixtures above. A corporate balance is left open from yesterday's stays.
  const yesterday = addDays(today, -1);
  await bookCorporate('PRM', addDays(today, 0), addDays(today, 2));

  // Arrivals today, one due in a room that still needs cleaning.
  const arriving = await bookDirect('phone', 'DLX', today, addDays(today, 2));
  await bookOta('STD', today, addDays(today, 1));
  await bookWebsite('STD', today, addDays(today, 3));
  if (arriving) {
    const detail = await s.getReservation(desk, arriving.reservationId);
    const room = detail.items[0]?.rooms[0];
    if (room) {
      await s.markRoomCondition(hk, { roomId: room.id, condition: 'dirty' });
      await s.createTask(managerCtx, { propertyId, roomId: room.id, kind: 'request', priority: 'urgent', notes: 'Deep clean before today\'s arrival' });
    }
  }

  // A room out of order, on the first room that can be cleared.
  for (const roomId of [...(types.DLX?.roomIds ?? [])].reverse()) {
    try {
      await s.createMaintenanceBlock(managerCtx, { propertyId, roomId, from: today, to: addDays(today, 3), reason: 'Air conditioner repair' });
      break;
    } catch (err) {
      if (!(err instanceof s.DomainError)) throw err;
    }
  }

  // An external oversale. Standard rooms are filled on a later date, then the channel sells one more.
  const oversaleDate = addDays(today, 21);
  for (let n = 0; n < (types.STD?.roomIds.length ?? 0); n++) await bookDirect('phone', 'STD', oversaleDate, addDays(oversaleDate, 1));
  await s.ingestChannelEvent(base, {
    connectionId: connection.id,
    eventKey: randomUUID(),
    externalReservationId: `SIM-${otaCounter++}`,
    sourceRevision: 1,
    kind: 'new',
    stay: { externalRoomId: 'SIM-STD', externalRateId: 'SIM-BAR', checkIn: oversaleDate, checkOut: addDays(oversaleDate, 1), adults: 2, children: 0, guestName: nextGuest(), nightlyMinor: types.STD?.rateMinor as number },
  });

  await drainChannels();

  // A publication the provider never answered. It stays visible until someone retries it.
  await s.queueRates(base, { propertyId, from: addDays(today, 30), to: addDays(today, 31) });
  channel.unknownNext('Simulated provider did not respond');
  await s.dispatchPublications(base, propertyId, () => channel, 1);

  // A closed cash shift with a variance waiting for manager review.
  const managerShift = await s.openShift(managerCtx, { propertyId, openingFloatMinor: 200_000 });
  const owing = stays.find((x) => x.checkOut > today && x.payer === 'guest' && x.checkIn <= yesterday);
  if (owing) await s.collectPayment(managerCtx, { folioId: owing.folioId, method: 'cash', amountMinor: 150_000, idempotencyKey: randomUUID() });
  const expectedCash = await withTenant(db, tenantId, (tx) => s.expectedCash(tx, managerCtx, managerShift.id, 200_000));
  await s.closeShift(managerCtx, { shiftId: managerShift.id, countedMinor: expectedCash - 15_000 });

  // A pending expense, and a few forward bookings for the calendar.
  await s.createExpense(desk, { propertyId, category: 'Supplies', description: 'Housekeeping chemicals', vendorName: 'Synthetic Vendor', netMinor: 85_000, paidVia: 'payable' });
  for (let n = 0; n < 12; n++) {
    const checkIn = addDays(today, int(1, 20));
    await bookDirect(pick(['phone', 'whatsapp'] as const), pick(['STD', 'DLX', 'PRM'] as const), checkIn, addDays(checkIn, int(1, 3)));
  }

  // A group part-way through its rooming list.
  const groupFrom = addDays(today, 12);
  const wedding = await s.createGroupBlock(managerCtx, { propertyId, name: 'Sharma wedding party (synthetic)', contactName: 'Rohit Sharma', roomTypeId: types.STD?.id as string, from: groupFrom, to: addDays(groupFrom, 2), quantity: 3, negotiatedNetMinor: Math.round((types.STD?.rateMinor as number) * 0.85), releaseOn: addDays(today, 8) });
  for (const fullName of [nextGuest(), nextGuest()]) await s.pickupGroupRoom(desk, { blockId: wedding.id, guest: { fullName }, adults: 2, children: 0, idempotencyKey: randomUUID() });

  // Attendance: an ordinary day, a late start, a forgotten clock-out, and a correction waiting for a decision.
  const punch = async (date: string, hour: number, action: 'in' | 'out', membershipId: string, minute = 0) => {
    clock.set(new Date(istInstant(date, hour).getTime() + minute * 60_000));
    return s.recordPunch(base, { propertyId, membershipId, action, source: 'self' });
  };
  for (const offset of [2, 1]) {
    const day = addDays(today, -offset);
    await s.scheduleShift(managerCtx, { propertyId, membershipId: housekeeper.membershipId, startDate: day, startTime: '08:00', endTime: '16:00' });
    await s.scheduleShift(managerCtx, { propertyId, membershipId: reception.membershipId, startDate: day, startTime: '14:00', endTime: '22:00' });
  }
  await punch(addDays(today, -2), 7, 'in', housekeeper.membershipId, 55);
  await punch(addDays(today, -2), 16, 'out', housekeeper.membershipId, 5);
  await punch(addDays(today, -2), 14, 'in', reception.membershipId);
  await punch(addDays(today, -2), 22, 'out', reception.membershipId);
  await punch(addDays(today, -1), 8, 'in', housekeeper.membershipId, 25);
  await punch(addDays(today, -1), 16, 'out', housekeeper.membershipId);
  await punch(addDays(today, -1), 14, 'in', reception.membershipId);
  clock.set(istInstant(today, 9));
  await s.requestCorrection({ ...base, actor: `user:${reception.userId}` }, { propertyId, membershipId: reception.membershipId, action: 'out', correctedAt: istInstant(addDays(today, -1), 22), reason: 'Left in a hurry and forgot to clock out' });

  // Stock with a real history: an opening count, an order received and billed, and one running low.
  const accounts = s.makeCtx({ db, clock }, tenantId, `user:${accountant.userId}`);
  const linen = await s.addSupplier(managerCtx, { propertyId, name: 'Rajasthan Linen Co (synthetic)' });
  const services = await s.addSupplier(managerCtx, { propertyId, name: 'Pink City Pest Control (synthetic)' });
  const towels = await s.addStockItem(managerCtx, { propertyId, name: 'Bath towel', unit: 'piece', category: 'Linen', reorderLevelMilli: 20_000 });
  const sheets = await s.addStockItem(managerCtx, { propertyId, name: 'Bed sheet', unit: 'piece', category: 'Linen', reorderLevelMilli: 15_000 });
  const shampoo = await s.addStockItem(managerCtx, { propertyId, name: 'Shampoo sachet', unit: 'piece', category: 'Consumables', reorderLevelMilli: 100_000 });
  await s.recordStockMovement(managerCtx, { itemId: towels.id, kind: 'opening', quantityMilli: 40_000, reason: 'Count at go-live' });
  await s.recordStockMovement(managerCtx, { itemId: sheets.id, kind: 'opening', quantityMilli: 30_000, reason: 'Count at go-live' });
  await s.recordStockMovement(managerCtx, { itemId: shampoo.id, kind: 'opening', quantityMilli: 120_000, reason: 'Count at go-live' });
  await s.recordStockMovement(managerCtx, { itemId: shampoo.id, kind: 'issue', quantityMilli: -45_000, department: 'Housekeeping' });
  await s.recordStockMovement(managerCtx, { itemId: towels.id, kind: 'wastage', quantityMilli: -2_000, reason: 'Stained beyond use' });
  const billedOrder = await s.createPurchaseOrder(managerCtx, { propertyId, supplierId: linen.id, lines: [{ itemId: towels.id, quantityMilli: 20_000, unitCostMinor: 45_000 }, { itemId: sheets.id, quantityMilli: 10_000, unitCostMinor: 85_000 }], idempotencyKey: randomUUID() });
  await s.decidePurchaseOrder(accounts, { orderId: billedOrder.id, approve: true });
  await s.receiveGoods(managerCtx, { orderId: billedOrder.id, lines: [{ orderLineId: billedOrder.lineIds[0] as string, quantityMilli: 20_000 }, { orderLineId: billedOrder.lineIds[1] as string, quantityMilli: 10_000 }], idempotencyKey: randomUUID() });
  await s.recordBill(accounts, { propertyId, supplierId: linen.id, orderId: billedOrder.id, invoiceNumber: 'RLC-1042', billDate: today, dueDate: addDays(today, 30), category: 'Linen', netMinor: 1_750_000, taxMinor: 210_000, idempotencyKey: randomUUID() });
  await s.createPurchaseOrder(managerCtx, { propertyId, supplierId: linen.id, lines: [{ itemId: shampoo.id, quantityMilli: 200_000, unitCostMinor: 800 }], idempotencyKey: randomUUID() });
  const pest = await s.recordBill(accounts, { propertyId, supplierId: services.id, invoiceNumber: 'PC-778', billDate: addDays(today, -12), dueDate: addDays(today, -5), category: 'Pest control', netMinor: 450_000, taxMinor: 81_000, idempotencyKey: randomUUID() });
  await s.payBill(accounts, { billId: pest.id, amountMinor: 200_000, method: 'bank', reference: 'NEFT-SYN-221', idempotencyKey: randomUUID() });

  // A channel remittance, net of commission, against the oldest bill the channel owes.
  const [owedByChannel] = await s.openReceivables(accounts, { propertyId, payerType: 'ota' });
  if (owedByChannel) {
    const commissionMinor = Math.round(owedByChannel.balanceMinor * 0.15);
    await s.recordSettlement(accounts, { propertyId, payerType: 'ota', payerName: 'Simulated OTA', reference: 'SIM-REMIT-001', receivedMinor: owedByChannel.balanceMinor - commissionMinor, commissionMinor, receivedOn: today, matches: [{ folioId: owedByChannel.folioId, amountMinor: owedByChannel.balanceMinor }], idempotencyKey: randomUUID() });
  }

  // Honest rules, not a trained model. Events are labelled synthetic; only one is verified, so only it moves prices.
  await s.saveRuleSet(managerCtx, { propertyId, config: { weekdayFactorsBp: [10_000, 9_500, 9_500, 9_500, 10_000, 11_500, 11_500], seasons: [], occupancySteps: [{ minOccupancyBp: 8_000, factorBp: 11_000 }], leadTimeSteps: [{ minDaysOut: 60, factorBp: 9_500 }] } });
  await s.addEventEntry(managerCtx, { propertyId, name: 'Jaipur demo festival (synthetic)', location: 'Jaipur', fromDate: addDays(today, 9), toDate: addDays(today, 11), factorBp: 13_000, source: 'Synthetic fixture, not a real event', synthetic: true, verifiedBy: 'Meera Joshi' });
  await s.addEventEntry(managerCtx, { propertyId, name: 'Unverified fair (synthetic)', location: 'Jaipur', fromDate: addDays(today, 15), toDate: addDays(today, 16), factorBp: 15_000, source: 'Synthetic fixture, awaiting verification', synthetic: true });
  await s.generateRecommendations(managerCtx, { propertyId, from: addDays(today, 7), to: addDays(today, 21), ratePlanId: planId });

  // --- Second tenant, for isolation checks ---
  const { rows: secondRows } = await admin.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ('Neem Tree Residency (synthetic demo)') RETURNING id`);
  const secondTenantId = (secondRows[0] as { id: string }).id;
  const second = s.makeCtx({ db, clock }, secondTenantId, 'system:seed');
  const secondProperty = await s.createProperty(second, { name: 'Neem Tree Residency', legalName: 'Neem Tree Residency (synthetic demo)', businessDate: today, address: 'Koregaon Park, Pune (synthetic address)' });
  await createUser(admin, secondTenantId, 'demo:neem-manager', 'Imran Qureshi', [{ propertyId: secondProperty, role: 'manager' }]);
  const secondConfig = await addHotelConfig(second, secondProperty, [{ code: 'STD', name: 'Neem Room', description: 'A simple, comfortable room.', rooms: Array.from({ length: 12 }, (_, i) => String(101 + i)), rateMinor: 240_000, baseOccupancy: 2, maxOccupancy: 3 }], today);
  await s.createReservation(second, { propertyId: secondProperty, source: 'phone', guest: { fullName: 'Second Tenant Guest' }, items: [{ productId: secondConfig.types.STD?.productId as string, ratePlanId: secondConfig.planId, checkIn: today, checkOut: addDays(today, 2), adults: 2, children: 0 }], idempotencyKey: randomUUID() });
  const secondSite = await s.createSite(second, { propertyId: secondProperty, slug: 'neem-tree', merchantRef: 'simulated-merchant-neem', content: { heading: 'Neem Tree Residency', tagline: 'A second synthetic hotel, on its own tenant', about: 'Exists to demonstrate that one hotel can never see another.', primaryColor: '#3B5B7A' } });
  await s.addSiteDomain(second, { siteId: secondSite.id, host: 'neem.localhost:3001', verified: true });
  await s.addSiteDomain(second, { siteId: secondSite.id, host: 'book.localhost:3001/neem', verified: true });
  await s.publishSite(second, { siteId: secondSite.id, version: 1 });

  clock.set(now);
  return {
    hotel: { tenantId, propertyId, siteId: site.id },
    secondTenant: { tenantId: secondTenantId, propertyId: secondProperty },
    businessDate: today,
    summary: { reservations: stays.length, days: HISTORY_DAYS },
  };
}
