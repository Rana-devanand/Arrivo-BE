import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { setPushSender, type PushMessage, type PushSender } from '../src/lib/push.js';

const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
};

const as = (name: string) => ({ Authorization: `Bearer dev:${name}` });
const TOKEN_A = 'tokenA_1234567890abcdefghij';
const TOKEN_B = 'tokenB_1234567890abcdefghij';

let db: MemoryDb;
let api: ReturnType<typeof request>;
let sent: { tokens: string[]; msg: PushMessage }[];
let dead: string[];

function fakeSender(): PushSender {
  return {
    async send(tokens, msg) {
      sent.push({ tokens, msg });
      return dead.filter((t) => tokens.includes(t));
    },
  };
}

beforeEach(() => {
  db = new MemoryDb();
  api = request(createApp(db, cfg));
  sent = [];
  dead = [];
  setPushSender(null);
});

afterEach(() => setPushSender(null));

async function makeAdmin(name: string) {
  const me = await api.get('/v1/me').set(as(name));
  const p = db.profiles.get(me.body.id);
  if (!p) throw new Error('no profile');
  p.role = 'ADMIN';
}

/** A person with these phones registered. */
async function personWithPhones(name: string, tokens: string[]) {
  await api.get('/v1/me').set(as(name));
  for (const pushToken of tokens) await api.post('/v1/devices').set(as(name)).send({ platform: 'android', pushToken });
  return `dev-${name}`;
}

describe('admin push test: who may use it', () => {
  it('needs a sign-in and the ADMIN role', async () => {
    expect((await api.post('/v1/admin/push-test').send({})).status).toBe(401);
    await api.get('/v1/me').set(as('bob'));
    expect((await api.get('/v1/admin/users/dev-bob/devices').set(as('bob'))).status).toBe(403);
    expect(
      (await api.post('/v1/admin/push-test').set(as('bob')).send({ userId: 'dev-bob', title: 'Hi', body: 'There' })).status,
    ).toBe(403);
    expect(sent).toHaveLength(0);
  });
});

describe('admin push test: the phones of a person', () => {
  it('lists the phones without ever showing the token', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A, TOKEN_B]);
    setPushSender(fakeSender());

    const res = await api.get(`/v1/admin/users/${id}/devices`).set(as('root'));
    expect(res.status).toBe(200);
    expect(res.body.pushEnabled).toBe(true);
    expect(res.body.devices).toHaveLength(2);
    expect(res.body.devices[0]).toMatchObject({ platform: 'android' });
    expect(typeof res.body.devices[0].id).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain('token');
    expect(JSON.stringify(res.body)).not.toContain(TOKEN_A);
  });

  it('says so when push is not set up, and 404s for someone who does not exist', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A]);
    expect((await api.get(`/v1/admin/users/${id}/devices`).set(as('root'))).body.pushEnabled).toBe(false);
    expect((await api.get('/v1/admin/users/nobody/devices').set(as('root'))).status).toBe(404);
  });
});

describe('admin push test: sending', () => {
  it('sends to all of a person\'s phones and does not return a token', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A, TOKEN_B]);
    setPushSender(fakeSender());

    const res = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, title: 'Test', body: 'Hello from Arrivo' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ attempted: 2, rejected: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.tokens.sort()).toEqual([TOKEN_A, TOKEN_B]);
    expect(sent[0]?.msg).toMatchObject({ title: 'Test', body: 'Hello from Arrivo', data: { type: 'admin_test' } });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN_A);
  });

  it('sends to just the phone that was picked', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A, TOKEN_B]);
    setPushSender(fakeSender());
    const list = await api.get(`/v1/admin/users/${id}/devices`).set(as('root'));
    const pick = (await db.listDevicesForAdmin(id)).find((d) => d.pushToken === TOKEN_B);
    expect(list.body.devices.map((d: { id: string }) => d.id)).toContain(pick?.id);

    const res = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, deviceId: pick?.id, title: 'Test', body: 'One phone' });
    expect(res.body.attempted).toBe(1);
    expect(sent[0]?.tokens).toEqual([TOKEN_B]);
  });

  it('a phone that is not registered, or a person with none, is a clear 409', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A]);
    await api.get('/v1/me').set(as('carol'));
    setPushSender(fakeSender());

    const wrongPhone = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, deviceId: 'nope', title: 'T', body: 'B' });
    expect(wrongPhone.status).toBe(409);
    const nobodyHome = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: 'dev-carol', title: 'T', body: 'B' });
    expect(nobodyHome.status).toBe(409);
    expect(nobodyHome.body.error.code).toBe('no_devices');
    expect(sent).toHaveLength(0);
  });

  it('removes a phone Firebase no longer knows and says how many were rejected', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A]);
    setPushSender(fakeSender());
    dead = [TOKEN_A];

    const res = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, title: 'T', body: 'B' });
    expect(res.body).toEqual({ attempted: 1, rejected: 1 });
    expect(await db.listPushTokens(id)).toEqual([]);
  });

  it('with buttons it sends data only and marks the push as a quick reply', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A]);
    setPushSender(fakeSender());

    const res = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, title: 'Check-in', body: 'Are you OK?', buttons: true });
    expect(res.status).toBe(200);
    expect(sent[0]?.msg).toMatchObject({ dataOnly: true, data: { type: 'admin_test', actions: 'quick_reply' }, title: 'Check-in', body: 'Are you OK?' });

    await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, title: 'Plain', body: 'No buttons' });
    expect(sent[1]?.msg.dataOnly).toBeUndefined();
    expect(sent[1]?.msg.data).toEqual({ type: 'admin_test' });
  });

  it('can send to a token pasted in, to that token only', async () => {
    await makeAdmin('root');
    setPushSender(fakeSender());

    const res = await api.post('/v1/admin/push-test').set(as('root')).send({ token: TOKEN_A, title: 'Test', body: 'Direct' });
    expect(res.status).toBe(200);
    expect(sent[0]?.tokens).toEqual([TOKEN_A]);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN_A);
  });

  it('refuses when push is off, when the request is wrong, and when Firebase fails', async () => {
    await makeAdmin('root');
    const id = await personWithPhones('bob', [TOKEN_A]);

    const off = await api.post('/v1/admin/push-test').set(as('root')).send({ userId: id, title: 'T', body: 'B' });
    expect(off.status).toBe(503);
    expect(off.body.error.code).toBe('push_unavailable');

    setPushSender(fakeSender());
    const send = (body: object) => api.post('/v1/admin/push-test').set(as('root')).send(body);
    expect((await send({ title: 'T', body: 'B' })).status).toBe(400);
    expect((await send({ userId: id, token: TOKEN_A, title: 'T', body: 'B' })).status).toBe(400);
    expect((await send({ userId: id, title: '', body: 'B' })).status).toBe(400);
    expect((await send({ userId: id, title: 'x'.repeat(61), body: 'B' })).status).toBe(400);
    expect((await send({ userId: id, title: 'T', body: 'x'.repeat(201) })).status).toBe(400);
    expect((await send({ token: 'short', title: 'T', body: 'B' })).status).toBe(400);
    expect((await send({ token: `${TOKEN_A} with spaces`, title: 'T', body: 'B' })).status).toBe(400);
    expect((await send({ userId: 'nobody', title: 'T', body: 'B' })).status).toBe(404);

    setPushSender({
      async send() {
        throw Object.assign(new Error('boom'), { code: 'messaging/internal-error' });
      },
    });
    const failed = await send({ userId: id, title: 'T', body: 'B' });
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('push_failed');
    expect(JSON.stringify(failed.body)).not.toContain('boom');
  });
});
