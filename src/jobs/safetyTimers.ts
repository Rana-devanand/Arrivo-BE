import type { Db } from '../db/types.js';
import { errorText, logError, logInfo } from '../lib/log.js';
import { notifyFollowers, notifyUser } from '../lib/notify.js';
import type { SafetyTimer } from '../types.js';

/**
 * Tells the contacts of everyone whose safety timer ran out without an "I'm safe". Runs on the server, so it works
 * when the phone is off. Several servers may run it together: a timer is claimed first, so contacts are told once.
 * When nobody could be told, the claim is given back and the next run tries again.
 */
export async function alertExpiredTimers(db: Db, nowMs = Date.now()): Promise<number> {
  const nowIso = new Date(nowMs).toISOString();
  let alerted = 0;
  for (const t of await db.listExpiredSafetyTimers(nowIso)) {
    try {
      if (!(await db.claimSafetyTimer(t.ownerId, t.endsAt, nowIso))) continue;
      if (await tellContacts(db, t)) alerted++;
      else await db.releaseSafetyTimer(t.ownerId, t.endsAt);
    } catch (e) {
      logError(`[timer] an alert failed: ${errorText(e)}`);
    }
  }
  if (alerted > 0) logInfo(`[timer] alerted=${alerted}`);
  return alerted;
}

/** Links "did not check in" and the later "is safe" on the contact's phone. */
export const timerAlertId = (t: SafetyTimer): string => `timer:${t.ownerId}:${Date.parse(t.endsAt)}`;

async function tellContacts(db: Db, t: SafetyTimer): Promise<boolean> {
  const profile = await db.upsertProfile({ id: t.ownerId, email: null, emailVerified: false, displayName: null }).catch(() => null);
  const who = profile?.displayName || 'Someone';
  const reached = await notifyFollowers(db, t.ownerId, undefined, {
    type: 'timer_expired',
    title: `${who} did not check in`,
    body: `${who}'s safety timer ran out and they have not said they are safe. Try calling now.`,
    // Only strings go out in a push: the place and the phone number stay in the app's own list.
    data: {
      sosId: timerAlertId(t),
      lat: t.lat,
      lng: t.lng,
      caller: { name: who, phone: profile?.phone ?? null, locatedAt: t.locatedAt },
    },
  });
  if (reached === 0) return false;
  await notifyUser(db, t.ownerId, {
    type: 'timer_expired',
    title: 'Your safety timer ran out',
    body: `${reached === 1 ? '1 contact was' : `${reached} contacts were`} told. Tap "I'm safe" in Arrivo if you are okay.`,
    data: { own: true },
  });
  return true;
}

/** For a long-running server: always on, because a person started the timer and counts on it. */
export function startSafetyTimerJob(db: Db, intervalMs = 30_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await alertExpiredTimers(db);
    } catch (e) {
      logError(`[timer] check failed: ${errorText(e)}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  void tick();
  return () => clearInterval(timer);
}
