import { createHmac } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { PASS_GROUPS, UNIT_CENTS, addMonths, buildQuota, chooseCredit, isValidPack, packPriceCents } from '../src/domain/passes.js';
import type { BillingConfig } from '../src/lib/dodo.js';
import { noCloudinary } from '../src/lib/cloudinary.js';
import { noPlaces } from '../src/lib/places.js';
import { noRouting } from '../src/lib/routing.js';
import type { JourneyPass } from '../src/types.js';

const cfg = { CORS_ORIGINS: '', WATCH_BASE_URL: 'https://arrivo.test/w', ENABLE_DEV_ROUTES: 'true' as const, DB_DRIVER: 'memory' as const };
const A = { Authorization: 'Bearer dev:alice' };
const B = { Authorization: 'Bearer dev:bob' };
const SECRET = `whsec_${Buffer.from('test-signing-secret').toString('base64')}`;
const DAY = 86_400_000;

const billing: BillingConfig = {
  apiKey: 'sk_test',
  mode: 'test',
  webhookSecret: SECRET,
  products: { monthly: 'p1', sixMonths: 'p2', yearly: 'p3' },
  passProducts: { 'everyday:1': 'pdt_e1', 'everyday:6': 'pdt_e6', 'everyday:12': 'pdt_e12', 'frequent:12': 'pdt_f12', single: 'pdt_one' },
  siteUrl: 'https://arrivo.test',
};

let db: MemoryDb;
let api: ReturnType<typeof request>;

beforeEach(() => {
  db = new MemoryDb();
  api = request(createApp(db, cfg, undefined, noPlaces, noCloudinary, noRouting, billing));
});

const eta = () => new Date(Date.now() + 2 * 3_600_000).toISOString();

async function contactFor(headers: Record<string, string>, name = 'Bob', email = 'bob@example.test') {
  const made = await request(createApp(db, cfg)).post('/v1/contacts').set(headers).send({ name, email });
  return made.body as { id: string; inviteCode: string };
}

/** Starts a journey and ends it (so the next one can start). Returns the response of the start. */
async function startAndFinish(headers: Record<string, string>, contactId: string) {
  const r = await api.post('/v1/journeys').set(headers).send({ destinationName: 'Goa', expectedArrival: eta(), contactIds: [contactId] });
  if (r.status === 201) await api.post(`/v1/journeys/${r.body.id}/complete`).set(headers);
  return r;
}

function signedWebhook(body: object) {
  const raw = JSON.stringify(body);
  const id = 'msg_1';
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(`${id}.${ts}.${raw}`).digest('base64');
  return api.post('/v1/billing/webhook').set({ 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` }).send(raw);
}

const paid = (userId: string, o: { id?: string; product?: string; quantity?: number } = {}) => ({
  type: 'payment.succeeded',
  timestamp: new Date().toISOString(),
  data: {
    payment_id: o.id ?? 'pay_1',
    total_amount: 400,
    metadata: { user_id: userId, kind: 'pass' },
    product_cart: [{ product_id: o.product ?? 'pdt_e12', quantity: o.quantity ?? 10 }],
    customer: { email: 'alice@example.test' },
  },
});

const pass = (o: Partial<JourneyPass> = {}): JourneyPass => ({
  id: 'ps1',
  userId: 'u',
  kind: 'everyday',
  months: 6,
  journeys: 5,
  amountCents: 250,
  paymentId: 'pay',
  startsAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
  createdAt: new Date().toISOString(),
  ...o,
});

describe('journey pass rules (FR-BIL-13)', () => {
  it('prices a pack from the unit price and only sells the listed sizes', () => {
    expect(packPriceCents({ group: 'everyday', months: 12, journeys: 10 })).toBe(UNIT_CENTS.everyday[12] * 10);
    expect(PASS_GROUPS.frequent.journeys).toContain(100);
    expect(isValidPack({ group: 'everyday', months: 6, journeys: 20 })).toBe(true);
    expect(isValidPack({ group: 'everyday', months: 6, journeys: 7 })).toBe(false);
    expect(isValidPack({ group: 'everyday', months: 3, journeys: 5 })).toBe(false);
    expect(isValidPack({ group: 'vip', months: 6, journeys: 5 })).toBe(false);
  });

  it('adds months without spilling into the next one', () => {
    expect(addMonths(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(addMonths(new Date('2026-12-06T10:00:00Z'), 12).toISOString()).toBe('2027-12-06T10:00:00.000Z');
  });

  it('uses the free journeys first, then the pass that runs out soonest, and nothing once expired or used', () => {
    const soon = pass({ id: 'soon', expiresAt: new Date(Date.now() + 5 * DAY).toISOString() });
    const later = pass({ id: 'later' });
    expect(chooseCredit(buildQuota([later, soon], {}, 0))).toEqual({ passId: null });
    expect(chooseCredit(buildQuota([later, soon], {}, 2))).toEqual({ passId: 'soon' });
    expect(chooseCredit(buildQuota([later, soon], { soon: 5 }, 2))).toEqual({ passId: 'later' });
    expect(chooseCredit(buildQuota([pass({ expiresAt: new Date(Date.now() - DAY).toISOString() })], {}, 2))).toBeNull();
    expect(chooseCredit(buildQuota([pass()], { ps1: 5 }, 2))).toBeNull();
    expect(buildQuota([later], { later: 2 }, 1)).toMatchObject({ freeLeft: 1, passLeft: 3, total: 4 });
  });
});

describe('starting journeys with a quota', () => {
  it('lets a free user start 2 journeys a month, then asks for a pass (402)', async () => {
    const c = await contactFor(A);
    await request(createApp(db, cfg)).post(`/v1/invitations/${c.inviteCode}/accept`).set(B);
    expect((await startAndFinish(A, c.id)).status).toBe(201);
    expect((await startAndFinish(A, c.id)).status).toBe(201);
    const third = await api.post('/v1/journeys').set(A).send({ destinationName: 'Goa', expectedArrival: eta(), contactIds: [c.id] });
    expect(third.status).toBe(402);
    expect(third.body.error.code).toBe('journey_quota');
    const me = await api.get('/v1/billing/me').set(A);
    expect(me.body.journeys).toMatchObject({ unlimited: false, freeLeft: 0, passLeft: 0, total: 0 });
  });

  it('does not count a cancelled journey', async () => {
    const c = await contactFor(A);
    await request(createApp(db, cfg)).post(`/v1/invitations/${c.inviteCode}/accept`).set(B);
    for (let i = 0; i < 3; i++) {
      const r = await api.post('/v1/journeys').set(A).send({ destinationName: 'Goa', expectedArrival: eta(), contactIds: [c.id] });
      expect(r.status).toBe(201);
      await api.post(`/v1/journeys/${r.body.id}/cancel`).set(A);
    }
  });

  it('keeps going on a pass, and the pass is used up', async () => {
    const c = await contactFor(A);
    await request(createApp(db, cfg)).post(`/v1/invitations/${c.inviteCode}/accept`).set(B);
    await startAndFinish(A, c.id);
    await startAndFinish(A, c.id);
    const uid = (await db.authenticate('dev:alice'))!.id;
    await db.createJourneyPass({ userId: uid, kind: 'everyday', months: 1, journeys: 1, amountCents: 60, paymentId: 'pay_y', startsAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * DAY).toISOString() });
    const on = await startAndFinish(A, c.id);
    expect(on.status).toBe(201);
    expect(on.body.passId).toBeTruthy();
    expect((await api.post('/v1/journeys').set(A).send({ destinationName: 'Goa', expectedArrival: eta(), contactIds: [c.id] })).status).toBe(402);
  });
});

describe('buying journeys', () => {
  it('lists packs and prices for the app and the website', async () => {
    const res = await api.get('/v1/billing/packs');
    expect(res.status).toBe(200);
    const e = res.body.groups.find((g: { key: string }) => g.key === 'everyday');
    expect(e.periods.find((p: { months: number }) => p.months === 12)).toMatchObject({ available: true });
    expect(e.periods.find((p: { months: number }) => p.months === 12).prices[0]).toEqual({ journeys: 5, priceCents: UNIT_CENTS.everyday[12] * 5 });
    expect(e.periods.find((p: { months: number }) => p.months === 6).available).toBe(true);
    expect(res.body.groups.find((g: { key: string }) => g.key === 'frequent').periods.find((p: { months: number }) => p.months === 1).available).toBe(false);
    expect(res.body.single.available).toBe(true);
    expect(res.body.freeJourneysPerMonth).toBe(2);
  });

  it('turns a pass from the app into a checkout only for what it says, and refuses a changed one', async () => {
    const t = await api.post('/v1/billing/pass-ticket').set(A).send({ kind: 'pack', group: 'everyday', months: 12, journeys: 10 });
    expect(t.status).toBe(201);
    const token = new URL(t.body.url).searchParams.get('pass') as string;
    expect(token.length).toBeGreaterThan(20);
    const bad = await api.post('/v1/billing/pass-checkout').send({ token: token.slice(0, -2) + 'xx' });
    expect(bad.status).toBe(410);
    const noSuch = await api.post('/v1/billing/pass-ticket').set(A).send({ kind: 'pack', group: 'everyday', months: 12, journeys: 7 });
    expect(noSuch.status).toBe(400);
    const unsold = await api.post('/v1/billing/pass-ticket').set(A).send({ kind: 'pack', group: 'frequent', months: 1, journeys: 50 });
    expect(unsold.status).toBe(503);
    expect((await api.post('/v1/billing/pass-ticket').send({ kind: 'single' })).status).toBe(401);
  });

  it('makes a pass from a paid payment, once, for the person in the metadata', async () => {
    const uid = (await db.authenticate('dev:alice'))!.id;
    expect((await signedWebhook(paid(uid))).body.result).toBe('created');
    expect((await signedWebhook(paid(uid))).body.result).toBe('duplicate');
    const list = await db.listJourneyPasses(uid);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'everyday', months: 12, journeys: 10, amountCents: 400 });
    const me = await api.get('/v1/billing/me').set(A);
    expect(me.body.journeys).toMatchObject({ freeLeft: 2, passLeft: 10, total: 12 });
    // Pass holders get the limits of Plus (10 contacts).
    expect(me.body.plan).toBe('plus');
    // Somebody else has nothing.
    expect((await api.get('/v1/billing/me').set(B)).body.journeys.passLeft).toBe(0);
  });

  it('ignores a payment for a pack size we do not sell, an unknown product, or no person', async () => {
    const uid = (await db.authenticate('dev:alice'))!.id;
    expect((await signedWebhook(paid(uid, { id: 'p2', quantity: 7 }))).body.result).toBe('ignored');
    expect((await signedWebhook(paid(uid, { id: 'p3', product: 'pdt_other' }))).body.result).toBe('ignored');
    const nobody = paid(uid, { id: 'p4' });
    delete (nobody.data.metadata as { user_id?: string }).user_id;
    expect((await signedWebhook(nobody)).body.result).toBe('unmatched');
    expect(await db.listJourneyPasses(uid)).toHaveLength(0);
  });

  it('sells one journey on its own', async () => {
    const uid = (await db.authenticate('dev:alice'))!.id;
    await signedWebhook(paid(uid, { id: 'p5', product: 'pdt_one', quantity: 1 }));
    expect((await db.listJourneyPasses(uid))[0]).toMatchObject({ kind: 'single', journeys: 1, months: 12 });
  });

  it('refuses an unsigned webhook', async () => {
    expect((await api.post('/v1/billing/webhook').send(paid('x'))).status).toBe(401);
  });
});
