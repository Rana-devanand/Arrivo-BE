import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { curiosityText, mayAlert, passingRadiusM, pickLandmark } from '../src/domain/landmarks.js';
import { forgetPlaceChecks } from '../src/lib/landmarks.js';
import { clearMemoryCache } from '../src/lib/cache.js';
import { noPlaces } from '../src/lib/places.js';
import type { Landmark, WikiProvider } from '../src/lib/wiki.js';

const cfg = {
  CORS_ORIGINS: '',
  WATCH_BASE_URL: 'https://arrivo.test/w',
  ENABLE_DEV_ROUTES: 'true' as const,
  DB_DRIVER: 'memory' as const,
};
const C = { Authorization: 'Bearer dev:carol' };
const B = { Authorization: 'Bearer dev:bob' };
const MIN = 60_000;

const fort: Landmark = {
  title: 'Red Fort',
  description: 'Fort in Delhi',
  summary: 'The Red Fort is a historic fort in Delhi. It was the main residence of the Mughal emperors.',
  image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a/fort.jpg/800px-fort.jpg',
  url: 'https://en.wikipedia.org/wiki/Red_Fort',
  qid: 'Q1',
  fame: 120,
  lat: 28.6562,
  lng: 77.241,
};
const temple: Landmark = { ...fort, title: 'Local Mandir', qid: 'Q2', fame: 8 };

let db: MemoryDb;
let api: ReturnType<typeof request>;
let calls: number;
let found: Landmark[];

function wiki(): WikiProvider {
  return {
    enabled: true,
    destination: async () => null,
    place: async () => null,
    photos: async () => ({ value: [], complete: true }),
    landmarks: async () => {
      calls++;
      return found;
    },
  };
}

beforeEach(() => {
  clearMemoryCache();
  forgetPlaceChecks();
  calls = 0;
  found = [fort, temple];
  db = new MemoryDb();
  api = request(createApp(db, cfg, undefined, noPlaces, undefined, undefined, null, undefined, { wiki: wiki() }));
});

async function start(extra: object = {}) {
  const made = await api.post('/v1/contacts').set(C).send({ name: 'Bob', email: 'bob@example.test' });
  await api.post(`/v1/invitations/${made.body.inviteCode}/accept`).set(B);
  const j = await api
    .post('/v1/journeys')
    .set(C)
    .send({
      destinationName: 'Agra',
      expectedArrival: new Date(Date.now() + 5 * 60 * MIN).toISOString(),
      contactIds: [made.body.id],
      placeAlerts: true,
      ...extra,
    });
  expect(j.status).toBe(201);
  return j.body as { id: string };
}

const upload = (id: string, lat = 28.6565, lng = 77.2412) =>
  api.post(`/v1/journeys/${id}/location`).set(C).send({ points: [{ lat, lng, recordedAt: new Date().toISOString() }] });
const carolGot = () => db.notifications.filter((n) => n.userId === 'dev-carol' && n.type === 'place_nearby');

describe('well-known places (FR-NOT-18) — the rules', () => {
  it('picks the most famous place that is close, has a picture and was not told about', () => {
    const at = { lat: 28.6565, lng: 77.2412 };
    expect(pickLandmark([temple, fort], at, 1500, new Set())?.title).toBe('Red Fort');
    expect(pickLandmark([fort], at, 1500, new Set(['Q1']))).toBeNull();
    expect(pickLandmark([fort], { lat: 28.7, lng: 77.3 }, 1500, new Set())).toBeNull();
    expect(pickLandmark([{ ...fort, image: undefined }], at, 1500, new Set())).toBeNull();
    expect(pickLandmark([temple], at, 1500, new Set())).toBeNull(); // not famous enough
  });

  it('walking sees less far than driving', () => {
    expect(passingRadiusM('walk')).toBeLessThan(passingRadiusM('car'));
  });

  it('keeps 30 minutes between two and 8 in all', () => {
    const now = Date.now();
    expect(mayAlert([], now)).toBe(true);
    expect(mayAlert([{ placeKey: 'a', sentAt: new Date(now - 10 * MIN).toISOString() }], now)).toBe(false);
    expect(mayAlert([{ placeKey: 'a', sentAt: new Date(now - 31 * MIN).toISOString() }], now)).toBe(true);
    const eight = Array.from({ length: 8 }, (_, i) => ({ placeKey: `k${i}`, sentAt: new Date(now - (100 + i) * MIN).toISOString() }));
    expect(mayAlert(eight, now)).toBe(false);
  });

  it('the text is curious, short and has no coordinates', () => {
    const t = curiosityText(fort, 1);
    expect(t.title).toContain('Red Fort');
    expect(t.body.length).toBeLessThanOrEqual(180);
    expect(t.body).not.toMatch(/28\.6|77\.2/);
  });
});

describe('well-known places (FR-NOT-18) — on a journey', () => {
  it('tells the traveller once and nobody else', async () => {
    const j = await start();
    expect((await upload(j.id)).status).toBe(202);
    const got = carolGot();
    expect(got).toHaveLength(1);
    expect(got[0]?.data.imageUrl).toContain('wikimedia.org');
    expect(JSON.stringify(got[0])).not.toContain('28.65');
    expect(db.notifications.filter((n) => n.userId === 'dev-bob' && n.type === 'place_nearby')).toHaveLength(0);
    forgetPlaceChecks();
    await upload(j.id); // the same place again: not told twice
    expect(carolGot()).toHaveLength(1);
  });

  it('does nothing when the switch is off', async () => {
    const j = await start({ placeAlerts: false });
    await upload(j.id);
    expect(carolGot()).toHaveLength(0);
    expect(calls).toBe(0);
  });

  it('asks Wikipedia once for the same square', async () => {
    const j = await start();
    await upload(j.id);
    forgetPlaceChecks();
    await upload(j.id, 28.6566, 77.2413);
    expect(calls).toBe(1);
  });

  it('a failing Wikipedia never breaks the location upload', async () => {
    found = [];
    const j = await start();
    const boom = request(createApp(db, cfg, undefined, noPlaces, undefined, undefined, null, undefined, { wiki: { ...wiki(), landmarks: async () => Promise.reject(new Error('down')) } }));
    const r = await boom.post(`/v1/journeys/${j.id}/location`).set(C).send({ points: [{ lat: 1, lng: 1, recordedAt: new Date().toISOString() }] });
    expect(r.status).toBe(202);
    expect(carolGot()).toHaveLength(0);
  });
});

describe('admin place test (FR-NOT-18)', () => {
  const A = { Authorization: 'Bearer dev:admin' };
  async function makeAdmin() {
    const me = await api.get('/v1/me').set(A);
    const p = db.profiles.get(me.body.id);
    if (!p) throw new Error('no profile');
    p.role = 'ADMIN';
  }
  const withPlace = () =>
    request(
      createApp(db, cfg, undefined, noPlaces, undefined, undefined, null, undefined, {
        wiki: {
          ...wiki(),
          place: async (title) =>
            title === 'Nowhere'
              ? null
              : {
                  value: { title: 'Taj Mahal', extract: fort.summary, image: fort.image, url: fort.url },
                  complete: true,
                },
        },
      }),
    );

  it('only an admin can use it', async () => {
    await api.get('/v1/me').set(C);
    expect((await api.post('/v1/admin/place-test').set(B).send({ userId: 'dev-carol' })).status).toBe(403);
  });

  it('sends the sample to the chosen person, with no journey', async () => {
    const a = withPlace();
    await a.get('/v1/me').set(C);
    const me = await a.get('/v1/me').set(A);
    db.profiles.get(me.body.id)!.role = 'ADMIN';
    const ok = await a.post('/v1/admin/place-test').set(A).send({ userId: 'dev-carol', place: 'Taj Mahal' });
    expect(ok.status).toBe(200);
    expect(ok.body.title).toBe('Taj Mahal');
    expect(carolGot()).toHaveLength(1);
    expect((await a.post('/v1/admin/place-test').set(A).send({ userId: 'dev-carol', place: 'Nowhere' })).status).toBe(404);
    expect((await a.post('/v1/admin/place-test').set(A).send({ userId: 'dev-nobody' })).status).toBe(404);
  });
});
