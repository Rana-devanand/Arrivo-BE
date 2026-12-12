import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';

const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
};

const as = (name: string) => ({ Authorization: `Bearer dev:${name}` });

let db: MemoryDb;
let api: ReturnType<typeof request>;

beforeEach(() => {
  db = new MemoryDb();
  api = request(createApp(db, cfg));
});

describe('answers to notifications with buttons', () => {
  it('needs a sign-in', async () => {
    expect((await api.post('/v1/push-replies').send({ clientId: 'abcdefgh', kind: 'im_fine' })).status).toBe(401);
  });

  it('saves "I\'m fine" without text, and a typed reply with it, for the caller only', async () => {
    const fine = await api.post('/v1/push-replies').set(as('alice')).send({ clientId: 'client-0001', kind: 'im_fine', title: 'Check-in', text: 'ignored' });
    expect(fine.status).toBe(204);
    const reply = await api.post('/v1/push-replies').set(as('alice')).send({ clientId: 'client-0002', kind: 'reply', text: '  On my way  ' });
    expect(reply.status).toBe(204);

    expect(db.pushReplies).toHaveLength(2);
    expect(db.pushReplies[0]).toMatchObject({ ownerId: 'dev-alice', kind: 'im_fine', replyText: null, title: 'Check-in' });
    expect(db.pushReplies[1]).toMatchObject({ ownerId: 'dev-alice', kind: 'reply', replyText: 'On my way' });
  });

  it('saves a repeat of the same answer once, and the same id from another person separately', async () => {
    const send = (who: string) => api.post('/v1/push-replies').set(as(who)).send({ clientId: 'client-0001', kind: 'im_fine' });
    await send('alice');
    await send('alice');
    await send('bob');
    expect(db.pushReplies.map((r) => r.ownerId)).toEqual(['dev-alice', 'dev-bob']);
  });

  it('refuses an empty reply, an unknown kind and a missing id', async () => {
    const send = (body: object) => api.post('/v1/push-replies').set(as('alice')).send(body);
    expect((await send({ clientId: 'client-0001', kind: 'reply' })).status).toBe(400);
    expect((await send({ clientId: 'client-0001', kind: 'reply', text: '   ' })).status).toBe(400);
    expect((await send({ clientId: 'client-0001', kind: 'shout' })).status).toBe(400);
    expect((await send({ kind: 'im_fine' })).status).toBe(400);
    expect((await send({ clientId: 'client-0001', kind: 'reply', text: 'x'.repeat(501) })).status).toBe(400);
    expect(db.pushReplies).toHaveLength(0);
  });

  it('replaces a time far in the future or past with the server time', async () => {
    await api.post('/v1/push-replies').set(as('alice')).send({ clientId: 'client-0001', kind: 'im_fine', answeredAt: '2099-01-01T00:00:00Z' });
    await api.post('/v1/push-replies').set(as('alice')).send({ clientId: 'client-0002', kind: 'im_fine', answeredAt: new Date(Date.now() - 60_000).toISOString() });
    const [future, recent] = db.pushReplies;
    expect(Date.parse(future!.answeredAt)).toBeLessThan(Date.now() + 1000);
    expect(Math.abs(Date.parse(recent!.answeredAt) - (Date.now() - 60_000))).toBeLessThan(2000);
  });
});
