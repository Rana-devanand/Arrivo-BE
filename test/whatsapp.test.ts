import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { notifyFollowers } from '../src/lib/notify.js';
import { cleanParam, setWhatsAppSender, verifyWhatsAppSignature, type WhatsAppSender } from '../src/lib/whatsapp.js';

const SECRET = 'app-secret-for-tests';
const VERIFY = 'verify-token-1234';
const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: VERIFY,
};
const as = (name: string) => ({ Authorization: `Bearer dev:${name}` });

interface Sent {
  kind: 'template' | 'text';
  to: string;
  template?: string;
  params?: string[];
  text?: string;
}

let db: MemoryDb;
let api: ReturnType<typeof request>;
let sent: Sent[];

function fakeSender(): WhatsAppSender {
  return {
    businessNumber: '919999900000',
    updateTemplate: 'arrivo_update',
    language: 'en',
    async sendTemplate(to, template, _language, params) {
      sent.push({ kind: 'template', to, template, params });
      return { ok: true };
    },
    async sendText(to, text) {
      sent.push({ kind: 'text', to, text });
      return { ok: true };
    },
  };
}

beforeEach(() => {
  sent = [];
  setWhatsAppSender(fakeSender());
  db = new MemoryDb();
  api = request(createApp(db, cfg));
});

afterEach(() => setWhatsAppSender(null));

const sign = (raw: string) => `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;

/** What Meta posts when a person sends a text to the business number. */
function inbound(from: string, text: string) {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from, type: 'text', text: { body: text } }] } }] }] });
  return api.post('/v1/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', sign(raw)).send(raw);
}

async function addContact(owner: string, name: string) {
  const res = await api.post('/v1/contacts').set(as(owner)).send({ name, phone: '+91 98765 43210' });
  expect(res.status).toBe(201);
  return res.body as { id: string; inviteCode: string };
}

const update = { type: 'journey_started' as const, title: 'Asha started a journey', body: 'Expected arrival 6:45 PM' };

describe('WhatsApp webhook (FR-NOT-16)', () => {
  it('answers Meta\'s set-up check only with the right verify token', async () => {
    const ok = await api.get('/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '12345' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('12345');
    const bad = await api.get('/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope-nope-nope', 'hub.challenge': '1' });
    expect(bad.status).toBe(403);
  });

  it('refuses a message without a valid signature', async () => {
    const raw = JSON.stringify({ entry: [] });
    expect((await api.post('/v1/whatsapp/webhook').set('content-type', 'application/json').send(raw)).status).toBe(401);
    const wrong = await api
      .post('/v1/whatsapp/webhook')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', 'sha256=' + '0'.repeat(64))
      .send(raw);
    expect(wrong.status).toBe(401);
  });

  it('"JOIN <code>" from the contact opts them in, and only then do updates reach them', async () => {
    const c = await addContact('asha', 'Mom');
    await notifyFollowers(db, 'dev-asha', undefined, update);
    expect(sent).toHaveLength(0); // nobody agreed yet: typing a number in is not consent

    expect((await inbound('919812345678', `join ${c.inviteCode}`)).status).toBe(200);
    await vi.waitFor(() => expect(sent.some((m) => m.kind === 'text' && m.text?.includes('You are set'))).toBe(true));
    expect((await api.get('/v1/contacts').set(as('asha'))).body.items[0]).toMatchObject({ id: c.id, whatsappOptedIn: true });

    sent = [];
    await notifyFollowers(db, 'dev-asha', undefined, update);
    expect(sent).toEqual([
      { kind: 'template', to: '919812345678', template: 'arrivo_update', params: ['Asha started a journey', 'Expected arrival 6:45 PM'] },
    ]);
  });

  it('accepts the code the way a person might type it', async () => {
    const c = await addContact('asha', 'Mom');
    const spaced = `${c.inviteCode.slice(0, 4)} ${c.inviteCode.slice(4)}`;
    await inbound('919812345678', `Join ${spaced}`);
    await vi.waitFor(() => expect(db.contacts.get(c.id)?.whatsapp?.inAt).toBeTruthy());
  });

  it('an unknown code opts nobody in and says so', async () => {
    await addContact('asha', 'Mom');
    await inbound('919812345678', 'JOIN ZZZZZZZZ');
    await vi.waitFor(() => expect(sent.some((m) => m.text?.includes('could not find'))).toBe(true));
    await notifyFollowers(db, 'dev-asha', undefined, update);
    expect(sent.filter((m) => m.kind === 'template')).toHaveLength(0);
  });

  it('"STOP" switches the number off for good', async () => {
    const c = await addContact('asha', 'Mom');
    await inbound('919812345678', `JOIN ${c.inviteCode}`);
    await vi.waitFor(() => expect(db.contacts.get(c.id)?.whatsapp?.inAt).toBeTruthy());

    await inbound('919812345678', 'stop');
    await vi.waitFor(() => expect(db.contacts.get(c.id)?.whatsapp?.outAt).toBeTruthy());

    sent = [];
    await notifyFollowers(db, 'dev-asha', undefined, update);
    expect(sent).toHaveLength(0);
  });

  it('only the contacts on this journey are messaged, and only for journey updates', async () => {
    // This scenario needs two contact slots.
    await db.createJourneyPass({ userId:'dev-asha',kind:'everyday',months:1,journeys:5,amountCents:900,
      paymentId:'fixture',startsAt:new Date().toISOString(),expiresAt:new Date(Date.now()+86400000).toISOString() });
    const a = await addContact('asha', 'Mom');
    const b = await api.post('/v1/contacts').set(as('asha')).send({ name: 'Dad', phone: '+91 91111 22222' });
    await inbound('919812345678', `JOIN ${a.inviteCode}`);
    expect(b.status).toBe(201);
    await inbound('919800000001', `JOIN ${b.body.inviteCode}`);
    await vi.waitFor(() => expect(db.contacts.get(b.body.id)?.whatsapp?.inAt).toBeTruthy());
    sent = [];

    await notifyFollowers(db, 'dev-asha', [a.id], update);
    expect(sent.map((m) => m.to)).toEqual(['919812345678']);

    sent = [];
    await notifyFollowers(db, 'dev-asha', undefined, { type: 'new_user', title: 'x', body: 'y' });
    expect(sent).toHaveLength(0);
  });

  it('gives the traveller a wa.me link that carries the invite code, and says when WhatsApp is off', async () => {
    const c = await addContact('asha', 'Mom');
    const res = await api.get(`/v1/contacts/${c.id}/whatsapp-link`).set(as('asha'));
    expect(res.status).toBe(200);
    expect(res.body.url).toBe(`https://wa.me/919999900000?text=${encodeURIComponent(`JOIN ${c.inviteCode}`)}`);
    // Someone else cannot get another person's link.
    expect((await api.get(`/v1/contacts/${c.id}/whatsapp-link`).set(as('eve'))).status).toBe(404);

    setWhatsAppSender(null);
    expect((await api.get(`/v1/contacts/${c.id}/whatsapp-link`).set(as('asha'))).status).toBe(503);
  });
});

describe('WhatsApp helpers', () => {
  it('template variables lose line breaks and long runs of spaces', () => {
    expect(cleanParam('Asha\n\nis   on\tthe way')).toBe('Asha is on the way');
    expect(cleanParam('x'.repeat(400), 50)).toHaveLength(50);
  });

  it('checks the signature against the exact bytes', () => {
    const raw = Buffer.from('{"a":1}');
    const good = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
    expect(verifyWhatsAppSignature(raw, good, SECRET)).toBe(true);
    expect(verifyWhatsAppSignature(Buffer.from('{"a":2}'), good, SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(raw, undefined, SECRET)).toBe(false);
  });
});
