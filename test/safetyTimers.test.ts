import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { alertExpiredTimers } from '../src/jobs/safetyTimers.js';
import { sweep } from '../src/jobs/sweep.js';
import { noPlaces } from '../src/lib/places.js';

const SECRET = 'a-long-test-cron-secret';
const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
  CRON_SECRET: SECRET,
};
const C = { Authorization: 'Bearer dev:carol' };
const B = { Authorization: 'Bearer dev:bob' };
const inMinutes = (m: number) => Date.now() + m * 60_000;

let db: MemoryDb;
let api: ReturnType<typeof request>;
const got = (user: string, type: string) => db.notifications.filter((n) => n.userId === user && n.type === type);

beforeEach(async () => {
  db = new MemoryDb();
  api = request(createApp(db, cfg));
  const made = await api.post('/v1/contacts').set(C).send({ name: 'Bob', email: 'bob@example.test' });
  await api.post(`/v1/invitations/${made.body.inviteCode}/accept`).set(B);
  await api.put('/v1/me').set(C).send({ phone: '+919876543210' });
});

const start = (extra: object = {}) => api.post('/v1/safety/timer').set(C).send({ minutes: 30, ...extra });

describe('safety timer', () => {
  it('tells the contacts once when it runs out, with the place and number', async () => {
    const locatedAt = new Date().toISOString();
    const res = await start({ lat: 18.5, lng: 73.8, locatedAt });
    expect(res.body.secondsLeft).toBe(1800);
    expect(await alertExpiredTimers(db, inMinutes(29))).toBe(0);
    expect(got('dev-bob', 'timer_expired')).toHaveLength(0);

    // Two servers looking at the same moment.
    const runs = await Promise.all([alertExpiredTimers(db, inMinutes(31)), alertExpiredTimers(db, inMinutes(31))]);
    expect(runs[0] + runs[1]).toBe(1);
    expect(await alertExpiredTimers(db, inMinutes(40))).toBe(0);

    const alerts = got('dev-bob', 'timer_expired');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.title).toBe('carol did not check in');
    expect(alerts[0]?.data).toMatchObject({ lat: 18.5, lng: 73.8, caller: { name: 'carol', phone: '+919876543210', locatedAt } });
    expect(got('dev-carol', 'timer_expired')).toHaveLength(1);
    expect((await api.get('/v1/safety/timer').set(C)).body.alertedAt).toBeTruthy();
  });

  it('says nothing when the person checked in in time', async () => {
    await start();
    await api.delete('/v1/safety/timer').set(C);
    await alertExpiredTimers(db, inMinutes(60));
    expect(db.notifications.filter((n) => n.userId === 'dev-bob' && n.type.startsWith('timer_'))).toHaveLength(0);
  });

  it('"I am safe" after the alert tells the contacts too', async () => {
    await start();
    await alertExpiredTimers(db, inMinutes(31));
    await api.delete('/v1/safety/timer').set(C);
    await api.delete('/v1/safety/timer').set(C);
    const safe = got('dev-bob', 'timer_safe');
    expect(safe).toHaveLength(1);
    expect(safe[0]?.data?.sosId).toBe(got('dev-bob', 'timer_expired')[0]?.data?.sosId);
  });

  it('tries again when nobody could be told', async () => {
    await start();
    const save = db.createNotification.bind(db);
    db.createNotification = async () => Promise.reject(new Error('down'));
    expect(await alertExpiredTimers(db, inMinutes(31))).toBe(0);
    expect((await api.get('/v1/safety/timer').set(C)).body.alertedAt).toBeNull();
    db.createNotification = save;
    expect(await alertExpiredTimers(db, inMinutes(32))).toBe(1);
    expect(got('dev-bob', 'timer_expired')).toHaveLength(1);
  });

  it('a new timer replaces one that ran out', async () => {
    await start();
    await alertExpiredTimers(db, inMinutes(31));
    expect((await start()).body.alertedAt).toBeNull();
    expect(await alertExpiredTimers(db, inMinutes(31))).toBe(1);
  });

  it('is also checked by the sweep and by its own endpoint', async () => {
    await start();
    await sweep(db, noPlaces, inMinutes(31));
    expect(got('dev-bob', 'timer_expired')).toHaveLength(1);
    expect((await api.post('/v1/internal/safety-timers')).status).toBe(401);
    const ok = await api.post('/v1/internal/safety-timers').set('Authorization', `Bearer ${SECRET}`);
    expect(ok.body).toEqual({ alerted: 0 });
  });
});
