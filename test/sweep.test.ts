import { encodePolyline } from '../src/lib/polyline.js';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';
import { sweep } from '../src/jobs/sweep.js';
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
const MIN = 60_000;

let db: MemoryDb;
let api: ReturnType<typeof request>;

beforeEach(() => {
  db = new MemoryDb();
  api = request(createApp(db, cfg));
});

/** Carol travels with Bob (who has the app) as her contact. */
async function start(extra: object = {}) {
  const made = await api.post('/v1/contacts').set(C).send({ name: 'Bob', email: 'bob@example.test' });
  await api.post(`/v1/invitations/${made.body.inviteCode}/accept`).set(B);
  const j = await api
    .post('/v1/journeys')
    .set(C)
    .send({
      destinationName: 'Home',
      expectedArrival: new Date(Date.now() + 120 * MIN).toISOString(),
      contactIds: [made.body.id],
      ...extra,
    });
  expect(j.status).toBe(201);
  return j.body as { id: string; trackToken: string };
}

const bobGot = (type: string) => db.notifications.filter((n) => n.userId === 'dev-bob' && n.type === type);
const at = (minutesFromNow: number) => Date.now() + minutesFromNow * MIN;

describe('5-minute sweep (FR-TRK-22)', () => {
  it('tells contacts and the traveller once when the location stops', async () => {
    const j = await start();
    await db.addLocationPoints(j.id, [{ lat: 30.7, lng: 76.7, recordedAt: new Date().toISOString() }]);

    expect((await sweep(db, noPlaces, at(5))).staleAlerts).toBe(0); // only 5 min quiet
    expect((await sweep(db, noPlaces, at(12))).staleAlerts).toBe(1);
    const alert = bobGot('location_stale');
    expect(alert).toHaveLength(1);
    expect(alert[0]?.title).toMatch(/has not updated for 12 min/);
    expect(JSON.stringify(alert[0])).not.toContain('30.7'); // never coordinates
    expect(db.notifications.some((n) => n.userId === 'dev-carol' && n.type === 'location_stale')).toBe(true);

    // Same quiet spell: not again.
    expect((await sweep(db, noPlaces, at(20))).staleAlerts).toBe(0);
    // The phone comes back, then goes quiet again: a new alert.
    await db.addLocationPoints(j.id, [{ lat: 30.71, lng: 76.71, recordedAt: new Date(at(21)).toISOString() }]);
    expect((await sweep(db, noPlaces, at(25))).staleAlerts).toBe(0);
    expect((await sweep(db, noPlaces, at(33))).staleAlerts).toBe(1);
  });

  it('a paused share is expected silence', async () => {
    const j = await start();
    const r = await api.post(`/v1/track/${j.trackToken}/sharing`).send({ paused: true });
    expect(r.status).toBe(200);
    expect((await sweep(db, noPlaces, at(30))).staleAlerts).toBe(0);
    await api.post(`/v1/track/${j.trackToken}/sharing`).send({ paused: false });
    expect((await sweep(db, noPlaces, at(30))).staleAlerts).toBe(1);
  });

  it('sends a due progress update from a recent location', async () => {
    const j = await start({ updateIntervalMinutes: 15 });
    await db.addLocationPoints(j.id, [{ lat: 30.7, lng: 76.7, recordedAt: new Date(at(15)).toISOString() }]);
    await sweep(db, noPlaces, at(16));
    expect(bobGot('journey_progress')).toHaveLength(1);
  });

  it('marks overdue journeys', async () => {
    await start({ expectedArrival: new Date(Date.now() + MIN).toISOString(), graceMinutes: 1 });
    expect((await sweep(db, noPlaces, at(10))).overdue).toBe(1);
  });

  it('the scheduler route needs the secret', async () => {
    expect((await api.post('/v1/internal/sweep')).status).toBe(401);
    const ok = await api.post('/v1/internal/sweep').set('Authorization', `Bearer ${cfg.CRON_SECRET}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('checked');
  });
});

describe('journey safety prompts',()=>{
  it('escalates an unanswered stop exactly once and accepts a later response',async()=>{
    const j=await start();
    const path='/v1/companion/'+j.id;
    await api.post(path).set(C).send({enabled:true});
    const now=Date.now();
    await db.addLocationPoints(j.id,Array.from({length:18},(_,i)=>({lat:30,lng:76,accuracy:10,recordedAt:new Date(now+i*MIN).toISOString()})));
    await sweep(db,noPlaces,now+14*MIN);
    expect((await db.companion(j.id)).pending).toBeUndefined();
    await sweep(db,noPlaces,now+17*MIN);
    expect((await db.companion(j.id)).pending).toBe('stop');
    await sweep(db,noPlaces,now+28*MIN);
    await sweep(db,noPlaces,now+33*MIN);
    expect(bobGot('journey_progress').filter(n=>n.title.includes('missed'))).toHaveLength(1);
    expect((await api.post(path).set(C).send({reply:'safe'})).body.prompt).toBeNull();
  });
  it('rejects low-quality GPS and detects a sustained night detour',async()=>{
    const j=await start({routePolyline:encodePolyline([{lat:30,lng:76},{lat:30,lng:76.1},{lat:30,lng:76.2}])});
    const path='/v1/companion/'+j.id;
    await api.post(path).set(C).send({enabled:true,night:true});
    const now=Date.now();
    await db.addLocationPoints(j.id,Array.from({length:9},(_,i)=>({lat:30.013,lng:76.02+i/1000,accuracy:i<4?500:12,recordedAt:new Date(now+i*MIN).toISOString()})));
    await sweep(db,noPlaces,now+4*MIN);
    expect((await db.companion(j.id)).pending).toBeUndefined();
    await sweep(db,noPlaces,now+8*MIN);
    expect((await db.companion(j.id)).pending).toBe('route');
    await api.post(path).set(C).send({reply:'detour'});
    await sweep(db,noPlaces,now+9*MIN);
    expect((await db.companion(j.id)).pending).toBeNull();
  });
});

it('suspends pending checks and hides shared battery on pause',async()=>{
  const {id,trackToken}=await start();
  const s=await db.companion(id);
  await db.saveCompanion(id,{...s,enabled:true,pending:'stop',asked:Date.now(),battery:34});
  expect((await api.post('/v1/track/'+trackToken+'/sharing').send({paused:true})).status).toBe(200);
  expect(await db.companion(id)).toMatchObject({pending:null,battery:null});
  await sweep(db,noPlaces,at(20));
  expect(bobGot('journey_progress')).toHaveLength(0);
});
