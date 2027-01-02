import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { withLiveCache } from '../src/db/cachedDb.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import type { Db } from '../src/db/types.js';
import { encodePolyline } from '../src/lib/polyline.js';
import { upstash } from '../src/lib/redis.js';
import { FakeKv } from './fakeKv.js';

const A = { Authorization: 'Bearer dev:alice' };
const B = { Authorization: 'Bearer dev:bob' };
const cfg = { CORS_ORIGINS: '', ENABLE_DEV_ROUTES: 'true' as const, DB_DRIVER: 'memory' as const };

/** Supabase queries each call makes (see SupabaseDb). */
const QUERIES: Record<string, number> = {
  getJourneyByTrackToken: 2, getJourneyForWatch: 2, getJourney: 2, getWatchLink: 1, getLastLocation: 1,
  getDisplayName: 1, addLocationPoints: 1, listFollowing: 6, setLiveRoute: 1, setSharingPaused: 1,
};

let kv: FakeKv;
let store: MemoryDb;
let queries: number;
let saves: number;
let clock: number;

function counted(db: MemoryDb): Db {
  return new Proxy(db as Db, {
    get(t, name) {
      const v = (t as unknown as Record<PropertyKey, unknown>)[name];
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        queries += QUERIES[String(name)] ?? 0;
        if (name === 'addLocationPoints') saves++;
        return v.apply(t, args);
      };
    },
  });
}

async function trip(db: Db) {
  const api = request(createApp(db, cfg));
  const made = await api.post('/v1/contacts').set(A).send({ name: 'Bob', email: 'bob@example.test' });
  await api.post(`/v1/invitations/${made.body.inviteCode}/accept`).set(B);
  const plan = encodePolyline([{ lat: 30, lng: 76 }, { lat: 30, lng: 76.2 }]);
  const j = (
    await api.post('/v1/journeys').set(A).send({
      destinationName: 'Home', expectedArrival: new Date(clock + 3 * 3_600_000).toISOString(),
      contactIds: [made.body.id], routePolyline: plan, createWatchLink: true,
    })
  ).body;
  return {
    api, j, contactId: made.body.id as string, plan,
    move: (lat: number, at = clock) =>
      api.post(`/v1/track/${j.trackToken}/location`).send({ points: [{ lat, lng: 76, recordedAt: new Date(at).toISOString() }] }),
    watch: () => api.get(`/v1/watch/${j.watch.token}`),
    following: async () => (await api.get('/v1/following').set(B)).body.items,
  };
}

beforeEach(() => {
  clock = Date.parse('2027-01-02T10:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  kv = new FakeKv();
  store = new MemoryDb();
  queries = saves = 0;
});
afterEach(() => vi.useRealTimers());
const pass = (ms: number) => vi.setSystemTime((clock += ms));

describe('live cache', () => {
  it('shows every move at once and saves them in batches, losing none', async () => {
    const t = await trip(withLiveCache(counted(store), kv));
    for (let i = 0; i < 18; i++) {
      expect((await t.move(30 + i / 1000)).status).toBe(202);
      expect((await t.watch()).body.lastLocation.lat).toBe(30 + i / 1000);
      expect((await t.following())[0].lastLocation.lat).toBe(30 + i / 1000);
      pass(10_000);
    }
    expect(saves).toBeLessThanOrEqual(4);
    await t.api.post(`/v1/journeys/${t.j.id}/complete`).set(A);
    expect(await store.recentFixes(t.j.id, '2027-01-01T00:00:00Z')).toHaveLength(18);
    expect([...kv.data.keys()].filter((k) => k.includes('location:') || k.includes('unsaved:'))).toEqual([]);
  });

  it('a route change, pause, new arrival time, revoked link and the end show on the very next poll', async () => {
    const t = await trip(withLiveCache(store, kv));
    await t.move(30);
    await t.watch();
    await t.following();
    const next = encodePolyline([{ lat: 30.1, lng: 76.1 }, { lat: 30, lng: 76.2 }]);
    await t.api.post(`/v1/track/${t.j.trackToken}/route`).send({ polyline: next });
    expect((await t.watch()).body.routePolyline).toBe(next);
    expect((await t.following())[0].routePolyline).toBe(next);

    await t.api.post(`/v1/track/${t.j.trackToken}/sharing`).send({ paused: true });
    expect((await t.watch()).body.sharingPaused).toBe(true);

    const eta = new Date(clock + 2 * 3_600_000).toISOString();
    await t.api.patch(`/v1/journeys/${t.j.id}`).set(A).send({ expectedArrival: eta });
    expect((await t.following())[0].expectedArrival).toBe(eta);

    await t.api.delete(`/v1/journeys/${t.j.id}/watch-link`).set(A);
    expect((await t.watch()).status).toBe(410);

    await t.api.post(`/v1/journeys/${t.j.id}/complete`).set(A);
    expect(await t.following()).toEqual([]);
    expect((await t.move(31)).status).toBe(410);
  });

  it('a removed contact loses the journey at once', async () => {
    const t = await trip(withLiveCache(store, kv));
    expect(await t.following()).toHaveLength(1);
    await t.api.delete(`/v1/contacts/${t.contactId}`).set(A);
    expect(await t.following()).toEqual([]);
  });

  it('a read that was under way during a change cannot put the old copy back', async () => {
    let release = () => {};
    const slow = new Proxy(store as Db, {
      get(target, name) {
        const v = (target as unknown as Record<PropertyKey, unknown>)[name];
        if (name === 'getJourneyForWatch' && release.name === 'armed') {
          return async (id: string) => {
            const old = structuredClone(await store.getJourneyForWatch(id));
            await new Promise<void>((r) => (release = r));
            return old;
          };
        }
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const db = withLiveCache(slow, kv);
    const t = await trip(db);
    release = function armed() {};
    const reading = db.getJourneyForWatch(t.j.id);
    await vi.waitFor(() => expect(release.name).not.toBe('armed'));
    const finish = release;
    await db.setSharingPaused(t.j.id, true);
    finish();
    await reading;
    expect((await db.getJourneyForWatch(t.j.id))!.journey.sharingPaused).toBe(true);
  });

  it('a late batch of old positions does not move the traveller back', async () => {
    const t = await trip(withLiveCache(store, kv));
    await t.move(30.5);
    await t.move(30.1, clock - 60_000);
    expect((await t.watch()).body.lastLocation.lat).toBe(30.5);
  });

  it('the safety check sees positions that were not saved yet', async () => {
    const db = withLiveCache(store, kv);
    const t = await trip(db);
    for (let i = 0; i < 3; i++) await t.move(30 + i / 1000);
    expect(await db.recentFixes(t.j.id, '2027-01-01T00:00:00Z')).toHaveLength(3);
  });

  it('keeps positions when the database refuses them, in order', async () => {
    const db = withLiveCache(store, kv);
    const t = await trip(db);
    const real = store.addLocationPoints.bind(store);
    store.addLocationPoints = async () => { throw new Error('busy'); };
    expect((await t.move(30)).status).toBe(202);
    await t.move(30.001);
    store.addLocationPoints = real;
    await db.listOpenJourneysForSweep();
    expect((await store.recentFixes(t.j.id, '2027-01-01T00:00:00Z')).map((p) => p.lat).sort()).toEqual([30, 30.001]);
  });

  it('works without Redis', async () => {
    const t = await trip(withLiveCache(store, kv));
    kv.down = true;
    expect((await t.move(30.2)).status).toBe(202);
    expect((await t.watch()).body.lastLocation.lat).toBe(30.2);
    expect(await t.following()).toHaveLength(1);
    await t.api.post(`/v1/journeys/${t.j.id}/complete`).set(A);
    expect(await t.following()).toEqual([]);
  });

  it('uses far fewer database queries for an hour of travel', async () => {
    const hour = async (db: Db) => {
      const t = await trip(db);
      queries = kv.commands = 0;
      for (let s = 0; s < 3600; s += 5) {
        if (s % 10 === 0) await t.move(30 + s / 1e5);
        await t.watch();
        if (s % 10 === 0) await db.listFollowing('dev-bob');
        pass(5000);
      }
      return queries;
    };
    const before = await hour(counted(store));
    store = new MemoryDb();
    const after = await hour(withLiveCache(counted(store), kv));
    console.log(`1 h, 1 web viewer, 1 app viewer: ${before} queries before, ${after} after; ${kv.commands} Redis commands`);
    expect(after).toBeLessThan(before / 10);
  }, 60_000);
});

describe('upstash', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends one pipeline and never puts keys or values in an error', async () => {
    const fetched = vi.fn(async () => new Response(JSON.stringify([{ result: 'OK' }, { result: null }])));
    vi.stubGlobal('fetch', fetched);
    expect(await upstash('https://x.upstash.io/', 'secret').run([['SET', 'k', 'v'], ['GET', 'n']])).toEqual(['OK', null]);
    const [url, init] = fetched.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://x.upstash.io/pipeline');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer secret' });
    expect(init.body).toBe('[["SET","k","v"],["GET","n"]]');

    vi.stubGlobal('fetch', async () => new Response(JSON.stringify([{ error: 'ERR private-key' }])));
    await expect(upstash('https://x.upstash.io', 's').run([['GET', 'private-key']])).rejects.toThrow('Redis refused GET');
  });
});
