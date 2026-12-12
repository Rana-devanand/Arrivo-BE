import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { parseTestNumbers, twilioVerify, withTestNumbers, type SmsVerifier } from '../src/lib/smsVerify.js';
import { tokenSession } from '../src/middleware/auth.js';
import type { AuthUser } from '../src/types.js';

/** A token shaped like Supabase's (header.payload.signature) for one sign-in session of one person. */
const jwt = (sub: string, session: string | null = 's1') => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256' })}.${b64(session === null ? { sub } : { sub, session_id: session })}.sig`;
};

/** The memory database, but it accepts JWT-shaped tokens like the Supabase one does. */
class JwtDb extends MemoryDb {
  async authenticate(token: string): Promise<AuthUser | null> {
    const s = tokenSession(token);
    if (!s) return super.authenticate(token);
    return { id: s.sub, email: `${s.sub}@example.test`, emailVerified: true, displayName: s.sub };
  }
}

/** Records the texts it was asked to send. The right code is 123456. */
class FakeSms implements SmsVerifier {
  started: string[] = [];
  async start(phone: string) {
    this.started.push(phone);
  }
  async check(_phone: string, code: string) {
    return code === '123456' ? ('approved' as const) : ('wrong' as const);
  }
}

const cfg = (twoStep: boolean) => ({
  CORS_ORIGINS: '',
  ENABLE_DEV_ROUTES: 'false' as const,
  DB_DRIVER: 'memory' as const,
  REQUIRE_2FA: twoStep ? ('true' as const) : ('false' as const),
});

function setup(twoStep = true) {
  const db = new JwtDb();
  const sms = new FakeSms();
  const app = createApp(db, cfg(twoStep), undefined, undefined, undefined, undefined, null, undefined, { sms });
  const as = (token: string) => ({
    get: (p: string) => request(app).get(p).set('Authorization', `Bearer ${token}`),
    post: (p: string, body: object = {}) => request(app).post(p).set('Authorization', `Bearer ${token}`).send(body),
  });
  return { db, sms, as };
}

describe('two-step sign-in (SMS code after Google, FR-ACC-11)', () => {
  it('reads the person and session of a token, and nothing from a dev token', () => {
    expect(tokenSession(jwt('u1', 'abc'))).toEqual({ sub: 'u1', key: 'abc' });
    expect(tokenSession(jwt('u1', null))).toEqual({ sub: 'u1', key: 'user:u1' });
    expect(tokenSession('dev:someone@example.com')).toBeNull();
    expect(tokenSession('a.b.c')).toBeNull();
  });

  it('refuses a sign-in that has not entered the code', async () => {
    const { as } = setup();
    const res = await as(jwt('u1')).get('/v1/me');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('two_step_required');
  });

  it('does not ask when the switch is off', async () => {
    const { as } = setup(false);
    expect((await as(jwt('u1')).get('/v1/me')).status).toBe(200);
  });

  it('never blocks the dev tokens of memory mode', async () => {
    const { as } = setup();
    expect((await as('dev:me@example.com').get('/v1/me')).status).toBe(200);
  });

  it('first time: number, then the code, then the sign-in works', async () => {
    const { as, sms, db } = setup();
    const me = as(jwt('u1'));
    const st = await me.get('/v1/two-step/status');
    expect(st.body).toEqual({ confirmed: false, phone: null });

    expect((await me.post('/v1/two-step/send', {})).status).toBe(400); // no number yet
    const sent = await me.post('/v1/two-step/send', { phone: '+919876543210' });
    expect(sent.status).toBe(200);
    expect(sms.started).toEqual(['+919876543210']);
    expect(sent.body.phone).toBe('•••••••210');
    expect(JSON.stringify(sent.body)).not.toContain('98765');

    const wrong = await me.post('/v1/two-step/verify', { code: '000000', phone: '+919876543210' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('wrong_code');
    expect((await me.get('/v1/me')).status).toBe(403);
    expect(await db.getTwoStepPhone('u1')).toBeNull(); // a wrong code saves nothing

    const ok = await me.post('/v1/two-step/verify', { code: '123456', phone: '+919876543210' });
    expect(ok.status).toBe(200);
    expect((await me.get('/v1/me')).status).toBe(200);
    expect(await db.getTwoStepPhone('u1')).toBe('+919876543210');
  });

  it('a new sign-in texts the saved number and ignores a number typed now', async () => {
    const { as, sms } = setup();
    await as(jwt('u1', 's1')).post('/v1/two-step/send', { phone: '+919876543210' });
    await as(jwt('u1', 's1')).post('/v1/two-step/verify', { code: '123456', phone: '+919876543210' });

    const later = as(jwt('u1', 's2')); // another phone or a fresh sign-in
    expect((await later.get('/v1/me')).status).toBe(403);
    expect((await later.get('/v1/two-step/status')).body).toEqual({ confirmed: false, phone: '•••••••210' });
    await later.post('/v1/two-step/send', { phone: '+14155550100' }); // an attacker\'s number
    expect(sms.started.at(-1)).toBe('+919876543210');
    expect((await later.post('/v1/two-step/verify', { code: '123456', phone: '+14155550100' })).status).toBe(200);
    expect((await later.get('/v1/me')).status).toBe(200);
  });

  it('one person\'s code does not open another person\'s sign-in', async () => {
    const { as } = setup();
    await as(jwt('u1')).post('/v1/two-step/verify', { code: '123456', phone: '+919876543210' });
    expect((await as(jwt('u1')).get('/v1/me')).status).toBe(200);
    expect((await as(jwt('u2')).get('/v1/me')).status).toBe(403);
    // The same session id under another person is not confirmed either.
    expect((await as(jwt('u2', 's1')).get('/v1/me')).status).toBe(403);
  });

  it('refuses a number without a country code', async () => {
    const { as } = setup();
    const res = await as(jwt('u1')).post('/v1/two-step/send', { phone: '9876543210' });
    expect(res.status).toBe(400);
  });

  it('limits how many codes one person can ask for', async () => {
    const { as } = setup();
    const me = as(jwt('u1'));
    for (let i = 0; i < 5; i++) {
      expect((await me.post('/v1/two-step/send', { phone: '+919876543210' })).status).toBe(200);
    }
    const sixth = await me.post('/v1/two-step/send', { phone: '+919876543210' });
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('too_many_tries');
  });

  it('says it is not set up when no SMS service is configured', async () => {
    const db = new JwtDb();
    const app = createApp(db, cfg(true));
    const res = await request(app)
      .post('/v1/two-step/send')
      .set('Authorization', `Bearer ${jwt('u1')}`)
      .send({ phone: '+919876543210' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('sms_unavailable');
  });
});

describe('test numbers', () => {
  it('parses digits=code pairs and skips bad ones', () => {
    const m = parseTestNumbers('919304266642=123456, +1 415 555 0100 = 654321, bad, 9=12');
    expect(m.get('919304266642')).toBe('123456');
    expect(m.get('14155550100')).toBe('654321');
    expect(m.size).toBe(2);
  });

  it('a test number gets no real text and uses its fixed code; others go to the real service', async () => {
    const real = new FakeSms();
    const v = withTestNumbers(real, parseTestNumbers('919304266642=555555'));
    await v.start('+919304266642');
    expect(real.started).toEqual([]);
    expect(await v.check('+919304266642', '555555')).toBe('approved');
    expect(await v.check('+919304266642', '123456')).toBe('wrong');
    await v.start('+14155550100');
    expect(real.started).toEqual(['+14155550100']);
    expect(await v.check('+14155550100', '123456')).toBe('approved');
  });
});

describe('Twilio Verify client', () => {
  const calls: { url: string; body: string; auth: string }[] = [];
  const reply = (status: number, body: object): typeof fetch =>
    (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body), auth: String((init.headers as Record<string, string>).authorization) });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  const conf = { accountSid: 'ACxxx', authToken: 'tok', serviceSid: 'VAyyy' };

  it('starts a text verification with basic auth', async () => {
    calls.length = 0;
    await twilioVerify(conf, reply(201, { status: 'pending' })).start('+919876543210');
    expect(calls[0]!.url).toBe('https://verify.twilio.com/v2/Services/VAyyy/Verifications');
    expect(calls[0]!.body).toBe('To=%2B919876543210&Channel=sms');
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from('ACxxx:tok').toString('base64')}`);
  });

  it('approved is approved, anything else (or no pending code) is wrong', async () => {
    expect(await twilioVerify(conf, reply(200, { status: 'approved' })).check('+1', '1')).toBe('approved');
    expect(await twilioVerify(conf, reply(200, { status: 'pending' })).check('+1', '1')).toBe('wrong');
    expect(await twilioVerify(conf, reply(404, { code: 20404 })).check('+1', '1')).toBe('wrong');
  });

  it('turns Twilio errors into plain ones without Twilio\'s own text', async () => {
    const limited = twilioVerify(conf, reply(429, { code: 60203, message: 'Max send attempts for +919876543210' }));
    await expect(limited.start('+919876543210')).rejects.toMatchObject({ status: 429, code: 'too_many_tries' });
    const bad = twilioVerify(conf, reply(400, { code: 60200, message: 'Invalid parameter' }));
    await expect(bad.start('+1')).rejects.toMatchObject({ code: 'bad_phone' });
    const down = twilioVerify(conf, reply(500, {}));
    const err = await down.start('+919876543210').catch((e: Error) => e);
    expect(err).toMatchObject({ status: 503, code: 'sms_unavailable' });
    expect(String((err as Error).message)).not.toContain('9876');
  });
});
