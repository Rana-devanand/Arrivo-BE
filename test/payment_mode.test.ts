import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { billingModesFrom } from '../src/bootstrap.js';
import { loadConfig } from '../src/config.js';
import { withLiveCache } from '../src/db/cachedDb.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { LAST_KNOWN_MS, SETTING_MS, createPayments, type BillingModes } from '../src/lib/paymentMode.js';
import type { Subscription } from '../src/types.js';
import { FakeKv } from './fakeKv.js';

const cfg = { CORS_ORIGINS: '', ENABLE_DEV_ROUTES: 'true' as const, DB_DRIVER: 'memory' as const };
const secret = (s: string) => `whsec_${Buffer.from(s).toString('base64')}`;
const SECRETS = { test: 'test-signing-secret-000', live: 'live-signing-secret-000' };

const ENV = {
  SITE_URL: 'https://site.test',
  DODO_TEST_API_KEY: 'key_test',
  DODO_TEST_WEBHOOK_SECRET: secret(SECRETS.test),
  DODO_TEST_PASS_PRODUCTS: '{"single":"pdt_t_single"}',
  DODO_TEST_PRODUCT_FAMILY_YEARLY: 'pdt_t_fam',
  DODO_LIVE_API_KEY: 'key_live',
  DODO_LIVE_WEBHOOK_SECRET: secret(SECRETS.live),
  DODO_LIVE_PASS_PRODUCTS: '{"single":"pdt_l_single"}',
  DODO_LIVE_PRODUCT_FAMILY_YEARLY: 'pdt_l_fam',
};
const modes = (over: Record<string, string> = {}) => billingModesFrom(loadConfig({ ...ENV, ...over }));

const ADMIN = { Authorization: 'Bearer dev:root' };
const ERIN = { Authorization: 'Bearer dev:erin' };
const SETTINGS = '/v1/admin/settings/payments';
const DAY = 24 * 60 * 60 * 1000;
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();

let db: MemoryDb;
let api: ReturnType<typeof request>;
let erin: string;
let dodo: { url: string; key: string; body: { product_cart?: { product_id: string }[]; discount_codes?: string[] } | null }[];

async function start(billing: BillingModes = modes()) {
  api = request(createApp(db, cfg, undefined, undefined, undefined, undefined, billing));
  const me = await api.get('/v1/me').set(ADMIN);
  db.profiles.get(me.body.id)!.role = 'ADMIN';
  erin = (await api.get('/v1/me').set(ERIN)).body.id;
}

beforeEach(async () => {
  db = new MemoryDb();
  dodo = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
      dodo.push({ url, key: init.headers.authorization ?? '', body: init.body ? JSON.parse(init.body) : null });
      if (url.includes('/customer-portal/')) return new Response('{"link":"https://portal.test/x"}');
      if (url.includes('/payments?')) return new Response('{"items":[]}');
      if (url.endsWith('/discounts')) return new Response('{"discount_id":"dsc_1"}');
      if (url.includes('/discounts/')) return new Response(null, { status: 204 });
      return new Response('{"session_id":"cks_1","checkout_url":"https://checkout.test/x"}');
    }),
  );
  await start();
});
afterEach(() => vi.unstubAllGlobals());

const turn = (live: boolean, who: Record<string, string> = ADMIN) => api.put(SETTINGS).set(who).send({ live });
const buySingle = () => api.post('/v1/billing/pass-checkout-session').set(ERIN).send({ kind: 'single' });
const allowance = async () => (await api.get('/v1/billing/me').set(ERIN)).body;

let messages = 0;
function webhook(mode: 'test' | 'live' | 'other', body: object) {
  const raw = JSON.stringify(body);
  const id = `msg_${++messages}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = mode === 'other' ? 'somebody-else' : SECRETS[mode];
  const sig = createHmac('sha256', Buffer.from(key)).update(`${id}.${ts}.${raw}`).digest('base64');
  return api
    .post('/v1/billing/webhook')
    .set({ 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}`, 'content-type': 'application/json' })
    .send(raw);
}
const paidSingle = (mode: 'test' | 'live', paymentId = `pay_${mode}`) =>
  webhook(mode, {
    type: 'payment.succeeded',
    data: { payment_id: paymentId, total_amount: 149, metadata: { user_id: erin, kind: 'pass' }, product_cart: [{ product_id: mode === 'live' ? 'pdt_l_single' : 'pdt_t_single', quantity: 1 }] },
  });
const subEvent = (mode: 'test' | 'live', type: string, over: Record<string, unknown> = {}) =>
  webhook(mode, {
    type,
    timestamp: new Date().toISOString(),
    data: {
      subscription_id: `sub_${mode}`,
      product_id: mode === 'live' ? 'pdt_l_fam' : 'pdt_t_fam',
      customer: { customer_id: `cus_${mode}`, email: 'erin@example.com' },
      metadata: { user_id: erin },
      next_billing_date: inDays(365),
      ...over,
    },
  });
const savedSub = (over: Partial<Subscription> = {}): Subscription => ({
  userId: erin,
  status: 'active',
  intervalMonths: 12,
  dodoSubscriptionId: 'sub_old',
  dodoCustomerId: 'cus_old',
  currentPeriodEnd: inDays(20),
  lastEventAt: inDays(-10),
  planKey: 'familyYearly',
  ...over,
});

describe('who may switch payments', () => {
  it('needs a sign-in and the ADMIN role, to read and to change', async () => {
    expect((await api.get(SETTINGS)).status).toBe(401);
    expect((await api.get(SETTINGS).set(ERIN)).status).toBe(403);
    expect((await api.put(SETTINGS).send({ live: true })).status).toBe(401);
    expect((await turn(true, ERIN)).status).toBe(403);
    expect(db.systemSetting?.livePayments).toBe(false);
  });

  it('starts in test, and saves who changed it and when', async () => {
    const before = await api.get(SETTINGS).set(ADMIN);
    expect(before.body).toMatchObject({ live: false, updatedBy: null, testKeys: { ready: true, missing: [] }, liveKeys: { ready: true, missing: [] } });
    const res = await turn(true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ live: true, updatedBy: { id: 'dev-root' } });
    expect(Date.now() - Date.parse(res.body.updatedAt)).toBeLessThan(5000);
    expect((await api.get(SETTINGS).set(ADMIN)).body.live).toBe(true);
  });

  it('refuses anything but true or false', async () => {
    for (const body of [{}, { live: 'true' }, { live: 1 }]) expect((await api.put(SETTINGS).set(ADMIN).send(body)).status).toBe(400);
  });

  it('never sends a key or secret', async () => {
    const text = JSON.stringify((await turn(true)).body);
    for (const value of Object.values(ENV).filter((v) => v !== ENV.SITE_URL)) expect(text).not.toContain(value);
  });
});

describe('live keys that are not complete', () => {
  it('says what is missing and stays in test', async () => {
    await start(modes({ DODO_LIVE_API_KEY: '', DODO_LIVE_WEBHOOK_SECRET: '' }));
    const res = await turn(true);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('live_not_ready');
    expect(res.body.error.message).toContain('DODO_LIVE_API_KEY, DODO_LIVE_WEBHOOK_SECRET');
    expect(db.systemSetting?.livePayments).toBe(false);
  });

  it('counts a product sold in test but not in live as missing', () => {
    expect(modes({ DODO_TEST_PASS_PRODUCTS: '{"single":"a","everyday:1:5":"b"}' }).missing.live).toEqual(['DODO_LIVE_PASS_PRODUCTS (no product for everyday:1:5)']);
    expect(modes({ DODO_LIVE_PRODUCT_FAMILY_YEARLY: '' }).missing.live).toEqual(['DODO_LIVE_PRODUCT_FAMILY_YEARLY']);
  });

  it('refuses the test webhook secret or key as the live one: test payments would count as real', () => {
    const same = modes({ DODO_LIVE_WEBHOOK_SECRET: ENV.DODO_TEST_WEBHOOK_SECRET });
    expect(same.live).toBeNull();
    expect(same.missing.live[0]).toContain('DODO_LIVE_WEBHOOK_SECRET');
    expect(modes({ DODO_LIVE_API_KEY: ENV.DODO_TEST_API_KEY }).live).toBeNull();
  });

  it('switched on by hand in Supabase anyway: nothing is sold, and no test payment is taken instead', async () => {
    await start(modes({ DODO_LIVE_API_KEY: '' }));
    await db.setLivePayments(true, 'dev-root');
    expect((await buySingle()).status).toBe(503);
    expect(dodo).toHaveLength(0);
    // Going back to test always works.
    expect((await turn(false)).status).toBe(200);
    expect((await buySingle()).status).toBe(201);
  });
});

describe('the variables from before (without TEST or LIVE)', () => {
  const OLD = { SITE_URL: 'https://site.test', DODO_API_KEY: 'old', DODO_WEBHOOK_SECRET: secret('old'), DODO_PASS_PRODUCTS: '{"single":"pdt_old"}' };

  it('always mean test mode, whatever DODO_MODE still says', () => {
    const t = billingModesFrom(loadConfig(OLD));
    expect([t.test?.apiKey, t.live, t.untagged]).toEqual(['old', null, 'test']);
    const l = billingModesFrom(loadConfig({ ...OLD, DODO_MODE: 'live' }));
    expect([l.test?.apiKey, l.live, l.untagged]).toEqual(['old', null, 'test']);
  });

  it('work next to the new ones for the other mode', () => {
    const { DODO_TEST_API_KEY: _a, DODO_TEST_WEBHOOK_SECRET: _b, DODO_TEST_PASS_PRODUCTS: _c, DODO_TEST_PRODUCT_FAMILY_YEARLY: _d, ...live } = ENV;
    const m = billingModesFrom(loadConfig({ ...OLD, ...live }));
    expect([m.test?.apiKey, m.live?.apiKey, m.missing.live]).toEqual(['old', 'key_live', []]);
  });
});

describe('new payments follow the setting', () => {
  it('uses the keys, address and products of the mode that is on', async () => {
    expect((await buySingle()).status).toBe(201);
    await turn(true);
    expect((await buySingle()).status).toBe(201);
    await turn(false);
    expect((await buySingle()).status).toBe(201);
    expect(dodo.map((d) => [new URL(d.url).host, d.key, d.body?.product_cart?.[0]?.product_id])).toEqual([
      ['test.dodopayments.com', 'Bearer key_test', 'pdt_t_single'],
      ['live.dodopayments.com', 'Bearer key_live', 'pdt_l_single'],
      ['test.dodopayments.com', 'Bearer key_test', 'pdt_t_single'],
    ]);
  });

  it('starts a payment in the right mode at once after a change by hand or on another server', async () => {
    await buySingle();
    db.systemSetting!.livePayments = true;
    await buySingle();
    expect(new URL(dodo[1]!.url).host).toBe('live.dodopayments.com');
  });

  it('a link the app made before the switch still opens, in the mode that is on now', async () => {
    const { url } = (await api.post('/v1/billing/shop-ticket').set(ERIN)).body;
    await turn(true);
    const res = await api.post('/v1/billing/shop-checkout').send({ token: url.split('#shop=')[1], kind: 'single' });
    expect(res.status).toBe(201);
    expect(new URL(dodo[0]!.url).host).toBe('live.dodopayments.com');
  });

  it('works the same behind the Redis live cache', async () => {
    const cached = withLiveCache(db, new FakeKv());
    api = request(createApp(cached, cfg, undefined, undefined, undefined, undefined, modes()));
    expect((await turn(true)).body.live).toBe(true);
    db.systemSetting!.livePayments = false;
    expect((await api.get(SETTINGS).set(ADMIN)).body.live).toBe(false);
    await buySingle();
    expect(new URL(dodo[0]!.url).host).toBe('test.dodopayments.com');
  });

  it('the admin payments list is of the mode that is on', async () => {
    expect((await api.get('/v1/admin/payments').set(ADMIN)).body.mode).toBe('test');
    await turn(true);
    expect((await api.get('/v1/admin/payments').set(ADMIN)).body.mode).toBe('live');
  });
});

describe('what was paid counts in its own mode', () => {
  it('a test checkout finished after the switch gives nothing while payments are live', async () => {
    await buySingle();
    await turn(true);
    expect((await paidSingle('test')).body.result).toBe('created');
    expect((await allowance()).journeys.passLeft).toBe(0);
    await turn(false);
    expect((await allowance()).journeys.passLeft).toBe(1);
  });

  it('a live payment counts in both modes', async () => {
    expect((await paidSingle('live')).status).toBe(200);
    expect((await allowance()).journeys.passLeft).toBe(1);
    await turn(true);
    expect((await allowance()).journeys.passLeft).toBe(1);
  });

  it('accepts the webhooks of both modes whichever is on, and no others', async () => {
    for (const live of [false, true]) {
      await turn(live);
      expect((await paidSingle('test', `t${live}`)).status).toBe(200);
      expect((await paidSingle('live', `l${live}`)).status).toBe(200);
      expect((await webhook('other', { type: 'payment.succeeded' })).status).toBe(401);
    }
    expect(db.passes.map((p) => p.paymentMode)).toEqual(['test', 'live', 'test', 'live']);
  });

  it('a live product inside a test-signed event makes no pass', async () => {
    const res = await webhook('test', {
      type: 'payment.succeeded',
      data: { payment_id: 'p', metadata: { user_id: erin, kind: 'pass' }, product_cart: [{ product_id: 'pdt_l_single', quantity: 1 }] },
    });
    expect(res.body.result).toBe('ignored');
  });

  it('a test Family plan shares nothing while payments are live', async () => {
    await subEvent('test', 'subscription.active');
    expect((await api.get('/v1/family').set(ERIN)).body.owner).toBe(true);
    await turn(true);
    expect((await api.get('/v1/family').set(ERIN)).body.owner).toBe(false);
    expect((await allowance()).plan).toBe('free');
  });
});

describe('subscriptions stay in the mode they were bought in', () => {
  it('a live one renews, opens its portal and is cancelled while test mode is on', async () => {
    await subEvent('live', 'subscription.active');
    expect(db.subscriptions.get(erin)?.paymentMode).toBe('live');
    expect((await allowance()).plan).toBe('family');

    expect((await api.post('/v1/billing/portal').set(ERIN)).status).toBe(200);
    expect([new URL(dodo[0]!.url).host, dodo[0]!.key]).toEqual(['live.dodopayments.com', 'Bearer key_live']);

    expect((await subEvent('live', 'subscription.renewed', { next_billing_date: inDays(700) })).body.result).toBe('applied');
    expect((await subEvent('live', 'subscription.cancelled')).body.result).toBe('applied');
    expect(db.subscriptions.get(erin)).toMatchObject({ status: 'cancelled', paymentMode: 'live' });
    expect((await allowance()).plan).toBe('family'); // paid until the period ends
  });

  it('a test one can still be managed after the switch, and does not stop a real purchase', async () => {
    await subEvent('test', 'subscription.active');
    await turn(true);
    expect((await api.post('/v1/billing/portal').set(ERIN)).status).toBe(200);
    expect(new URL(dodo[0]!.url).host).toBe('test.dodopayments.com');
    expect((await api.post('/v1/billing/checkout-session').set(ERIN).send({ plan: 'familyYearly' })).status).toBe(201);
    expect((await subEvent('live', 'subscription.active')).body.result).toBe('applied');
    expect(db.subscriptions.get(erin)).toMatchObject({ dodoSubscriptionId: 'sub_live', paymentMode: 'live' });
    // The test one ending later changes nothing for the real one.
    expect((await subEvent('test', 'subscription.expired')).body.result).toBe('ignored');
    expect((await allowance()).plan).toBe('family');
  });

  it('a live event replaces a test row even when the test row is newer', async () => {
    await db.upsertSubscription(savedSub({ paymentMode: 'test', lastEventAt: inDays(1) }));
    expect((await subEvent('live', 'subscription.active')).body.result).toBe('applied');
  });

  it('someone with an ended real subscription cannot buy a test one over it', async () => {
    await db.upsertSubscription(savedSub({ paymentMode: 'live', status: 'expired' }));
    const res = await api.post('/v1/billing/checkout-session').set(ERIN).send({ plan: 'familyYearly' });
    expect(res.status).toBe(409);
    expect(dodo).toHaveLength(0);
  });

  it('rows from before modes were saved count as test', async () => {
    await db.upsertSubscription(savedSub());
    await turn(true);
    expect((await allowance()).plan).toBe('free');

    await turn(false);
    expect((await allowance()).plan).toBe('family');
    await api.post('/v1/billing/portal').set(ERIN);
    expect(new URL(dodo[0]!.url).host).toBe('test.dodopayments.com');
    expect((await subEvent('test', 'subscription.renewed', { subscription_id: 'sub_old' })).body.result).toBe('applied');
    expect(db.subscriptions.get(erin)?.paymentMode).toBe('test');
  });
});

describe('offers belong to the mode they were made in', () => {
  it('shows, sells and ends an offer in its own mode', async () => {
    const made = await api.post('/v1/admin/coupons').set(ADMIN).send({ code: 'LAUNCH20', title: 'Launch', percentOff: 20, endsAt: inDays(1) });
    expect(made.body.paymentMode).toBe('test');
    expect((await api.get('/v1/billing/offers').set(ERIN)).body.offers).toHaveLength(1);

    await turn(true);
    expect((await api.get('/v1/billing/offers').set(ERIN)).body.offers).toHaveLength(0);
    expect((await api.post('/v1/billing/checkout-session').set(ERIN).send({ plan: 'familyYearly', coupon: 'LAUNCH20' })).status).toBe(400);
    const again = await api.post('/v1/admin/coupons').set(ADMIN).send({ code: 'LAUNCH20', title: 'Launch', percentOff: 20, endsAt: inDays(1) });
    expect(again.body.error.message).toContain('test mode');

    dodo = [];
    expect((await api.post(`/v1/admin/coupons/${made.body.id}/end`).set(ADMIN)).status).toBe(200);
    expect(new URL(dodo[0]!.url).host).toBe('test.dodopayments.com');
  });
});

describe('when the setting cannot be read', () => {
  const down = () => vi.spyOn(db, 'getSystemSetting').mockRejectedValue(new Error('down'));

  it('starts no payment, gives test purchases nothing and keeps real ones working', async () => {
    await paidSingle('test');
    await start(); // a server that never read the setting
    down();
    expect((await buySingle()).status).toBe(503);
    expect(dodo).toHaveLength(0);
    expect((await api.get('/v1/billing/plans')).body.available).toBe(false);
    expect((await allowance()).journeys.passLeft).toBe(0);
    await paidSingle('live');
    expect((await allowance()).journeys.passLeft).toBe(1);
  });

  it('a missing row is not taken for test mode', async () => {
    db.systemSetting = null;
    expect((await buySingle()).status).toBe(503);
  });

  it('remembers the last value for a few minutes, then stops', async () => {
    let now = 0;
    const payments = createPayments(db, modes(), () => now);
    await db.setLivePayments(true, 'a');
    expect(await payments.mode()).toBe('live');
    const read = down();
    now = SETTING_MS - 1;
    await payments.mode();
    expect(read).not.toHaveBeenCalled();
    now = LAST_KNOWN_MS - 1;
    expect((await payments.forNewPayment()).mode).toBe('live');
    now = LAST_KNOWN_MS;
    expect(await payments.mode()).toBeNull();
    await expect(payments.forNewPayment()).rejects.toMatchObject({ status: 503 });
  });

  it('notices a change by hand within seconds where the setting is remembered', async () => {
    let now = 0;
    const payments = createPayments(db, modes(), () => now);
    expect(await payments.mode()).toBe('test');
    db.systemSetting!.livePayments = true;
    now = SETTING_MS;
    expect(await payments.mode()).toBe('live');
  });
});
