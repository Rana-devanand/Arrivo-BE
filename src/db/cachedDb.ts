import { createHash } from 'node:crypto';

import { isOpen } from '../domain/journeyRules.js';
import { errorText, logError } from '../lib/log.js';
import type { Command, Kv } from '../lib/redis.js';
import type { FollowedJourney, Journey, LocationPoint, WatchLink } from '../types.js';
import type { Db } from './types.js';

/** How long a copy may be used. Every change made through the API replaces it at once; this is only the safety net. */
export const COPY_SECONDS = 60;
/** Locations are saved to the database at most this often per journey, in one insert. */
export const SAVE_EVERY_SECONDS = 60;
/**
 * After a change the copy is replaced by this mark for a moment. A request that read the old row just
 * before the change can then not put it back (copies are only written where nothing is).
 */
const CHANGED = 'changed';
const CHANGED_SECONDS = 10;
const LOCATION_SECONDS = 24 * 3600;
const SAVE_BATCH = 500;
const NAME_MS = 60_000;

type Owned = { journey: Journey; ownerId: string };

/**
 * Keeps what a live journey asks for again and again (the journey, its watch link, the latest position,
 * who follows it) in Redis, so the database is used when something changes and not on every poll.
 *
 * The database stays the truth: each change is written there first. When Redis does not answer,
 * everything goes to the database as if this were not here.
 */
export function withLiveCache(inner: Db, kv: Kv, prefix = 'arrivo:'): Db {
  const journeyKey = (id: string) => `${prefix}journey:${id}`;
  const locationKey = (id: string) => `${prefix}location:${id}`;
  const unsavedKey = (id: string) => `${prefix}unsaved:${id}`;
  const savedKey = (id: string) => `${prefix}saved:${id}`;
  const followingKey = (userId: string) => `${prefix}following:${userId}`;
  // The link's secret itself is not stored as a key.
  const linkKey = (token: string) => `${prefix}link:${createHash('sha256').update(token).digest('hex')}`;

  /** Null when Redis failed. */
  async function attempt(commands: Command[]): Promise<unknown[] | null> {
    try {
      return await kv.run(commands);
    } catch (e) {
      logError(`[redis] using the database instead: ${errorText(e)}`);
      return null;
    }
  }

  function parsed<T>(raw: unknown): T | null {
    if (typeof raw !== 'string' || raw === CHANGED) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  const copy = (key: string, value: unknown, seconds = COPY_SECONDS): Command => ['SET', key, JSON.stringify(value), 'EX', seconds, 'NX'];

  async function read<T>(key: string, load: () => Promise<T | null>): Promise<T | null> {
    const got = await attempt([['GET', key]]);
    const hit = parsed<T>(got?.[0]);
    if (hit) return hit;
    const fresh = await load();
    if (fresh && got) await attempt([copy(key, fresh)]);
    return fresh;
  }

  /** Tried twice: pausing, ending and removing someone must show at once. */
  async function changed(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const marks = keys.map((k): Command => ['SET', k, CHANGED, 'EX', CHANGED_SECONDS]);
    if (!(await attempt(marks))) await attempt(marks);
  }
  const journeyChanged = (id: string) => changed([journeyKey(id)]);

  const journey = (id: string) => read<Owned>(journeyKey(id), () => inner.getJourneyForWatch(id));

  /** Moves locations waiting in Redis to the database. */
  async function save(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const popped = await attempt(ids.map((id): Command => ['LPOP', unsavedKey(id), SAVE_BATCH]));
    if (!popped) return;
    for (const [i, id] of ids.entries()) {
      const rows = popped[i];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const points = rows.map((r) => parsed<LocationPoint>(r)).filter((p): p is LocationPoint => p !== null);
      try {
        await inner.addLocationPoints(id, points);
      } catch (e) {
        logError(`[redis] locations not saved yet, will try again: ${errorText(e)}`);
        await attempt([['LPUSH', unsavedKey(id), ...rows.map(String).reverse()]]);
      }
    }
  }

  /** Accounts behind these contacts, whose "following" list is about to change. */
  const followers = async (ownerId: string, contactIds: string[]) =>
    (await inner.listContactUserIds(ownerId, contactIds).catch((): string[] => [])).map(followingKey);

  // A journey's background key never changes, so which journey it opens is simply remembered.
  const trackIds = new Map<string, string>();
  const names = new Map<string, { name: string; until: number }>();

  const live: Partial<Db> = {
    // -- Reads ---------------------------------------------------------------
    getJourneyForWatch: journey,

    async getJourney(ownerId, id) {
      const found = await journey(id);
      return found && found.ownerId === ownerId ? found.journey : null;
    },

    async getJourneyByTrackToken(token) {
      const id = trackIds.get(token);
      if (id) {
        const found = await journey(id);
        return found && found.journey.trackToken === token ? found : null;
      }
      const found = await inner.getJourneyByTrackToken(token);
      if (found) {
        if (trackIds.size > 5000) trackIds.clear();
        trackIds.set(token, found.journey.id);
      }
      return found;
    },

    getWatchLink: (token) => read<WatchLink>(linkKey(token), () => inner.getWatchLink(token)),

    getLastLocation: (id) => read<LocationPoint>(locationKey(id), () => inner.getLastLocation(id)),

    async getDisplayName(id) {
      const hit = names.get(id);
      if (hit && hit.until > Date.now()) return hit.name;
      const name = await inner.getDisplayName(id);
      if (names.size > 5000) names.clear();
      names.set(id, { name, until: Date.now() + NAME_MS });
      return name;
    },

    /** Who someone follows is kept for a minute; where those journeys are now is read fresh every time. */
    async listFollowing(userId) {
      const list = (await read<FollowedJourney[]>(followingKey(userId), () => inner.listFollowing(userId))) ?? [];
      if (list.length === 0) return [];
      const ids = list.map((f) => f.journeyId);
      const got = (await attempt([['MGET', ...ids.map(journeyKey), ...ids.map(locationKey)]]))?.[0];
      if (!Array.isArray(got)) return inner.listFollowing(userId);
      const out: FollowedJourney[] = [];
      for (const [i, f] of list.entries()) {
        const now = (parsed<Owned>(got[i]) ?? (await journey(f.journeyId)))?.journey;
        if (!now || !isOpen(now.status)) continue;
        const last = parsed<LocationPoint>(got[ids.length + i]) ?? (await live.getLastLocation!(f.journeyId));
        out.push({
          ...f,
          status: now.status,
          expectedArrival: now.expectedArrival,
          routePolyline: now.liveRoutePolyline ?? now.routePolyline,
          lastLocation: last ? { lat: last.lat, lng: last.lng, recordedAt: last.recordedAt } : null,
        });
      }
      return out;
    },

    // -- Locations -----------------------------------------------------------
    async addLocationPoints(id, points) {
      if (points.length === 0) return;
      const newest = points.reduce((a, b) => (Date.parse(b.recordedAt) > Date.parse(a.recordedAt) ? b : a));
      const got = await attempt([
        ['RPUSH', unsavedKey(id), ...points.map((p) => JSON.stringify(p))],
        ['EXPIRE', unsavedKey(id), LOCATION_SECONDS],
        ['SET', locationKey(id), JSON.stringify(newest), 'EX', LOCATION_SECONDS, 'GET'],
        ['SET', savedKey(id), 1, 'EX', SAVE_EVERY_SECONDS, 'NX'],
      ]);
      if (!got) return inner.addLocationPoints(id, points);
      // An old batch that arrived late must not move the traveller back.
      const before = parsed<LocationPoint>(got[2]);
      if (before && Date.parse(before.recordedAt) > Date.parse(newest.recordedAt)) {
        await attempt([['SET', locationKey(id), JSON.stringify(before), 'EX', LOCATION_SECONDS]]);
      }
      if (got[3] === 'OK') await save([id]);
    },

    /** The safety check looks at the last 20 minutes, so everything is saved first. */
    async recentFixes(id, since) {
      await save([id]);
      return inner.recentFixes(id, since);
    },

    /** Every 5 minutes: also saves the last positions of phones that went quiet. */
    async listOpenJourneysForSweep() {
      const open = await inner.listOpenJourneysForSweep();
      await save(open.map((j) => j.id));
      return open;
    },

    // -- Changes: the database first, then the copies --------------------------
    async createJourney(ownerId, input) {
      const made = await inner.createJourney(ownerId, input);
      await changed(await followers(ownerId, input.contactIds));
      return made;
    },

    async updateJourney(ownerId, id, patch, from) {
      const updated = await inner.updateJourney(ownerId, id, patch, from);
      await journeyChanged(id);
      if (updated && !isOpen(updated.status)) {
        await save([id]);
        // Nobody may see the position any more, so it does not stay here.
        await attempt([['DEL', locationKey(id)]]);
      }
      return updated;
    },

    async setSharingPaused(id, paused) {
      await inner.setSharingPaused(id, paused);
      await journeyChanged(id);
    },

    async setLiveRoute(id, polyline) {
      const saved = await inner.setLiveRoute(id, polyline);
      await journeyChanged(id);
      return saved;
    },

    // Also when the claim failed: the copy it was based on is then out of date.
    async claimProgressUpdate(id, previous, nowIso) {
      const won = await inner.claimProgressUpdate(id, previous, nowIso);
      await journeyChanged(id);
      return won;
    },

    async claimStaleAlert(id, previous, nowIso) {
      const won = await inner.claimStaleAlert(id, previous, nowIso);
      await journeyChanged(id);
      return won;
    },

    async setJourneyPass(id, passId) {
      await inner.setJourneyPass(id, passId);
      await journeyChanged(id);
    },

    async revokeWatchLinks(id, ownerId) {
      const tokens = await inner.revokeWatchLinks(id, ownerId);
      await changed(tokens.map(linkKey));
      return tokens;
    },

    async removeContactFromOpenJourneys(ownerId, contactId) {
      const lists = await followers(ownerId, [contactId]);
      const open = await inner.getOpenJourney(ownerId);
      await inner.removeContactFromOpenJourneys(ownerId, contactId);
      await changed([...lists, ...(open ? [journeyKey(open.id)] : [])]);
    },

    async updateContactStatus(ownerId, id, status) {
      const before = await followers(ownerId, [id]);
      const contact = await inner.updateContactStatus(ownerId, id, status);
      await changed([...new Set([...before, ...(await followers(ownerId, [id]))])]);
      return contact;
    },

    async answerInvite(contactId, userId, status, name) {
      const contact = await inner.answerInvite(contactId, userId, status, name);
      await changed([followingKey(userId)]);
      return contact;
    },

    async updateProfile(id, patch) {
      const profile = await inner.updateProfile(id, patch);
      names.delete(id);
      return profile;
    },
  };

  return new Proxy(inner, {
    get(target, name) {
      const own = (live as Record<PropertyKey, unknown>)[name];
      if (own) return own;
      const value = (target as unknown as Record<PropertyKey, unknown>)[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
