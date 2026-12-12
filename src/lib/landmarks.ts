import type { Db } from '../db/types.js';
import { CELL_SEARCH_RADIUS_M, PLACE_FRESH_MS, cellOf, curiosityText, mayAlert, passingRadiusM, pickLandmark, placeKeyOf, seedOf } from '../domain/landmarks.js';
import type { Journey, LocationPoint } from '../types.js';
import { cached } from './cache.js';
import { errorText, logError, logInfo } from './log.js';
import { getPushSender } from './push.js';
import { noWiki, type Landmark, type WikiProvider } from './wiki.js';

const KEEP_MS = 14 * 24 * 3_600_000;
/** Checked at most this often per journey: uploads come every minute or so and most find nothing new. */
const CHECK_EVERY_MS = 60_000;

let source: WikiProvider = noWiki;
const lastCheck = new Map<string, number>();

/** Called when the app is built, with the Wikipedia provider. Without one, the feature is simply off. */
export function setLandmarkSource(w: WikiProvider | null): void {
  source = w ?? noWiki;
}

/** Only Wikimedia pictures go into a notification. */
const wikimediaImage = (u: string | undefined): string | undefined => {
  try {
    const url = new URL(u ?? '');
    return url.protocol === 'https:' && (url.hostname === 'wikimedia.org' || url.hostname.endsWith('.wikimedia.org')) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Tells the traveller, once, about a well-known place they are passing (FR-NOT-18): a curious title, a short fact
 * and Wikipedia's picture. Only the traveller gets it, never their contacts. Runs when the phone uploads a location and
 * in the 5-minute sweep. The place lookup is kept per ~1 km square for everybody (it holds nothing about a person).
 * Never throws.
 */
export async function maybeAlertLandmark(
  db: Db,
  journey: Journey,
  ownerId: string,
  uploaded: LocationPoint[],
  nowMs = Date.now(),
): Promise<boolean> {
  try {
    if (!source.enabled || !journey.placeAlerts || journey.status !== 'active' || journey.sharingPaused) return false;
    const newest = [...uploaded].sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0];
    if (!newest || nowMs - Date.parse(newest.recordedAt) > PLACE_FRESH_MS) return false;
    if (nowMs - (lastCheck.get(journey.id) ?? 0) < CHECK_EVERY_MS) return false;
    lastCheck.set(journey.id, nowMs);

    const done = await db.listPlaceAlerts(journey.id);
    if (!mayAlert(done, nowMs)) return false;

    const cell = cellOf(newest.lat, newest.lng);
    const list = await cached<Landmark[]>(db, cell.key, KEEP_MS, async () => ({
      value: await source.landmarks({ lat: cell.lat, lng: cell.lng }, CELL_SEARCH_RADIUS_M),
      complete: true,
    }));
    if (!list) return false;
    const pick = pickLandmark(list, newest, passingRadiusM(journey.mode), new Set(done.map((d) => d.placeKey)));
    if (!pick) return false;
    if (!(await db.recordPlaceAlert(journey.id, placeKeyOf(pick), pick.title, new Date(nowMs).toISOString()))) return false;

    await deliverPlaceAlert(db, ownerId, journey.id, pick);
    logInfo(`[place] told journey=${journey.id} fame=${pick.fame}`);
    return true;
  } catch (e) {
    logError(`[place] failed: ${errorText(e)}`);
    return false;
  }
}


/** Saves the "passing near" notification in the traveller's list and pushes it, with the picture. Returns how many phones were tried. */
export async function deliverPlaceAlert(db: Db, ownerId: string, journeyId: string | null, pick: Landmark): Promise<number> {
  const text = curiosityText(pick, seedOf(pick.title));
  const imageUrl = wikimediaImage(pick.image);
  try {
    await db.createNotification(ownerId, {
      type: 'place_nearby',
      title: text.title,
      body: text.body,
      data: { ...(journeyId ? { journeyId } : {}), placeTitle: pick.title, ...(imageUrl ? { imageUrl } : {}), ...(pick.url ? { url: pick.url } : {}) },
    });
  } catch (e) {
    logError(`[place] could not save the notification: ${errorText(e)}`);
  }
  const sender = getPushSender();
  if (!sender) return 0;
  const tokens = await db.listPushTokens(ownerId);
  if (tokens.length === 0) return 0;
  const dead = await sender.send(tokens, {
    title: text.title,
    body: text.body,
    imageUrl,
    data: { type: 'place_nearby', ...(journeyId ? { journeyId } : {}) },
  });
  await Promise.all(dead.map((t) => db.deletePushToken(t)));
  return tokens.length;
}

/** The Wikipedia provider the app was built with (for the admin test). */
export function getLandmarkSource(): WikiProvider {
  return source;
}

/** For tests. */
export function forgetPlaceChecks(): void {
  lastCheck.clear();
}
