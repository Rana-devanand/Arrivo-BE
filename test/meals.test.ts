import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { dueMeal, localClock } from '../src/domain/meals.js';
import { sweep } from '../src/jobs/sweep.js';
import type { Cloudinary } from '../src/lib/cloudinary.js';
import { noPlaces } from '../src/lib/places.js';

const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
  CRON_SECRET: 'a-long-test-cron-secret',
};
const C = { Authorization: 'Bearer dev:carol' };
const B = { Authorization: 'Bearer dev:bob' };
const D = { Authorization: 'Bearer dev:dave' };
const HOUR = 3_600_000;
const IST = 330;

const photos: Cloudinary = {
  enabled: true,
  ticket: (u, kind) => ({
    uploadUrl: 'https://upload.test',
    apiKey: 'k',
    timestamp: 1,
    signature: 's',
    publicId: `arrivo/${kind === 'meal' ? 'meals' : 'plates'}/${u}/x`,
    overwrite: false,
    invalidate: false,
  }),
  isOwnAvatar: () => false,
  isOwnPlate: () => false,
  isOwnMeal: (url, u) => url.includes(`/arrivo/meals/${u}/`),
};

let db: MemoryDb;
let api: ReturnType<typeof request>;

beforeEach(() => {
  db = new MemoryDb();
  api = request(createApp(db, cfg, undefined, noPlaces, photos));
});

/** A UTC time that is `h:m` on the phone's clock, a day or so from now. */
function localTime(h: number, m: number, offset = IST): number {
  const base = Date.now() + 24 * HOUR;
  const d = new Date(base);
  const utc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m) - offset * 60_000;
  return utc < Date.now() + HOUR ? utc + 24 * HOUR : utc;
}

async function start(extra: object = {}) {
  const made = await api.post('/v1/contacts').set(C).send({ name: 'Bob', email: 'bob@example.test' });
  await api.post(`/v1/invitations/${made.body.inviteCode}/accept`).set(B);
  const j = await api
    .post('/v1/journeys')
    .set(C)
    .send({
      destinationName: 'Goa',
      expectedArrival: new Date(Date.now() + 3 * 24 * HOUR).toISOString(),
      contactIds: [made.body.id],
      mealCheckins: true,
      tzOffsetMinutes: IST,
      ...extra,
    });
  expect(j.status).toBe(201);
  return j.body as { id: string };
}

const carolGot = (type: string) => db.notifications.filter((n) => n.userId === 'dev-carol' && n.type === type);
const bobGot = (type: string) => db.notifications.filter((n) => n.userId === 'dev-bob' && n.type === type);

describe('meal windows (FR-NOT-17)', () => {
  it('reads the traveller\'s own clock from the phone offset', () => {
    const ms = Date.UTC(2026, 11, 6, 20, 0); // 20:00 UTC
    expect(localClock(ms, IST)).toEqual({ day: '2026-12-07', minutes: 1 * 60 + 30 });
    expect(localClock(ms, null).minutes).toBe(20 * 60);
  });

  it('picks breakfast, lunch and dinner and nothing in between', () => {
    const j = {
      mealCheckins: true,
      tzOffsetMinutes: IST,
      startedAt: new Date(Date.now() - 5 * HOUR).toISOString(),
      expectedArrival: new Date(Date.now() + 10 * HOUR).toISOString(),
      status: 'active' as const,
      sharingPaused: false,
    };
    expect(dueMeal(j, localTime(9, 0))?.meal).toBe('breakfast');
    expect(dueMeal(j, localTime(13, 0))?.meal).toBe('lunch');
    expect(dueMeal(j, localTime(20, 0))?.meal).toBe('dinner');
    expect(dueMeal(j, localTime(11, 0))).toBeNull();
    expect(dueMeal(j, localTime(3, 0))).toBeNull();
  });

  it('is off for short trips, when switched off and while sharing is paused', () => {
    const base = {
      mealCheckins: true,
      tzOffsetMinutes: IST,
      startedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
      expectedArrival: new Date(Date.now() + 10 * HOUR).toISOString(),
      status: 'active' as const,
      sharingPaused: false,
    };
    const lunch = localTime(13, 0);
    expect(dueMeal(base, lunch)).not.toBeNull();
    expect(dueMeal({ ...base, expectedArrival: new Date(Date.now() + 3 * HOUR).toISOString() }, lunch)).toBeNull();
    expect(dueMeal({ ...base, mealCheckins: false }, lunch)).toBeNull();
    expect(dueMeal({ ...base, sharingPaused: true }, lunch)).toBeNull();
  });
});

describe('asking the traveller (FR-NOT-17)', () => {
  it('asks once per meal per day and tells nobody else yet', async () => {
    await start();
    const t = localTime(13, 0);
    expect((await sweep(db, noPlaces, t)).mealQuestions).toBe(1);
    expect((await sweep(db, noPlaces, t + 5 * 60_000)).mealQuestions).toBe(0);
    expect(carolGot('meal_checkin')).toHaveLength(1);
    expect(carolGot('meal_checkin')[0]?.title).toBe('Have you had lunch?');
    expect(bobGot('meal_checkin')).toHaveLength(0);
    expect(bobGot('meal_answer')).toHaveLength(0);
    // The next day's lunch is a new question.
    expect((await sweep(db, noPlaces, t + 24 * HOUR)).mealQuestions).toBe(1);
  });

  it('does not ask when the switch was off or the trip is short', async () => {
    await start({ mealCheckins: false });
    expect((await sweep(db, noPlaces, localTime(13, 0))).mealQuestions).toBe(0);
  });
});

describe('answering (FR-NOT-17)', () => {
  async function asked() {
    await start();
    await sweep(db, noPlaces, localTime(13, 0));
    return carolGot('meal_checkin')[0]!.data.checkinId as string;
  }

  it('"ate" tells the contacts, once', async () => {
    const id = await asked();
    const r = await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'ate' });
    expect(r.status).toBe(200);
    expect(bobGot('meal_answer')).toHaveLength(1);
    expect(bobGot('meal_answer')[0]?.title).toMatch(/has had lunch/);
    await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'ate' });
    expect(bobGot('meal_answer')).toHaveLength(1);
  });

  it('a typed reply reaches the contacts and needs text', async () => {
    const id = await asked();
    expect((await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'reply' })).status).toBe(400);
    await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'reply', text: 'Dal rice at a dhaba' });
    expect(bobGot('meal_answer')[0]?.body).toBe('Dal rice at a dhaba');
    expect((await db.getMealCheckin(id))?.replyText).toBe('Dal rice at a dhaba');
  });

  it('a photo must be the traveller\'s own meal photo', async () => {
    const id = await asked();
    const bad = await api
      .post(`/v1/meal-checkins/${id}/answer`)
      .set(C)
      .send({ answer: 'photo', photoUrl: 'https://example.com/a.jpg' });
    expect(bad.status).toBe(400);
    const url = 'https://res.cloudinary.com/x/image/upload/arrivo/meals/dev-carol/abc.jpg';
    const ok = await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'photo', photoUrl: url });
    expect(ok.status).toBe(200);
    expect(bobGot('meal_answer')[0]?.data.photoUrl).toBe(url);
  });

  it('user B and strangers cannot answer user A\'s question', async () => {
    const id = await asked();
    expect((await api.post(`/v1/meal-checkins/${id}/answer`).set(B).send({ answer: 'ate' })).status).toBe(404);
    expect((await api.post(`/v1/meal-checkins/${id}/answer`).set(D).send({ answer: 'ate' })).status).toBe(404);
    expect((await api.post(`/v1/meal-checkins/${id}/answer`).send({ answer: 'ate' })).status).toBe(401);
    expect(bobGot('meal_answer')).toHaveLength(0);
  });

  it('gives a signed photo permit to the signed-in person only', async () => {
    expect((await api.post('/v1/meal-checkins/photo-ticket')).status).toBe(401);
    const r = await api.post('/v1/meal-checkins/photo-ticket').set(C);
    expect(r.status).toBe(200);
    expect(r.body.publicId).toContain('arrivo/meals/dev-carol/');
  });
});

describe('admin meal test (FR-NOT-17)', () => {
  const A = { Authorization: 'Bearer dev:admin' };
  async function makeAdmin() {
    const me = await api.get('/v1/me').set(A);
    const p = db.profiles.get(me.body.id);
    if (!p) throw new Error('no profile');
    p.role = 'ADMIN';
  }

  it('only an admin can use it', async () => {
    await start();
    expect((await api.post('/v1/admin/meal-test').set(B).send({ userId: 'dev-carol' })).status).toBe(403);
    expect((await api.post('/v1/admin/meal-test').send({ userId: 'dev-carol' })).status).toBe(401);
  });

  it('needs a running journey', async () => {
    await makeAdmin();
    const r = await api.post('/v1/admin/meal-test').set(A).send({ userId: 'dev-carol' });
    expect(r.status).toBe(409);
    expect(r.body.error?.code ?? r.body.code).toBe('no_journey');
  });

  it('asks the traveller at any time, again for the same meal, and tells contacts only after an answer', async () => {
    await start({ mealCheckins: false });
    await makeAdmin();
    const ok = await api.post('/v1/admin/meal-test').set(A).send({ userId: 'dev-carol', meal: 'lunch' });
    expect(ok.status).toBe(200);
    expect(ok.body.meal).toBe('lunch');
    const again = await api.post('/v1/admin/meal-test').set(A).send({ userId: 'dev-carol', meal: 'lunch' });
    expect(again.status).toBe(200);
    expect(bobGot('meal_answer')).toHaveLength(0);
    const id = carolGot('meal_checkin')[0]!.data.checkinId as string;
    expect((await api.post(`/v1/meal-checkins/${id}/answer`).set(C).send({ answer: 'ate' })).status).toBe(200);
    expect(bobGot('meal_answer')).toHaveLength(1);
  });
});
