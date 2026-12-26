import type { Db } from '../db/types.js';
import type { NewNotification, NotificationType } from '../types.js';
import { errorText, logError, logInfo } from './log.js';
import { getPushSender } from './push.js';
import { cleanParam, getWhatsAppSender } from './whatsapp.js';

/**
 * Writes an in-app notification and pushes it to the person's phones. A failure here
 * must never break the action that caused it (starting a journey, accepting an
 * invite...), so errors are only logged. True when it was saved, so the person will see it in the app.
 */
export async function notifyUser(db: Db, userId: string, n: NewNotification): Promise<boolean> {
  let saved = true;
  try {
    await db.createNotification(userId, n);
  } catch (e) {
    saved = false;
    logError(`[notify] could not save a notification: ${errorText(e)}`);
  }
  await pushToUser(db, userId, n);
  return saved;
}

async function pushToUser(db: Db, userId: string, n: NewNotification): Promise<void> {
  const sender = getPushSender();
  if (!sender) return;
  try {
    const tokens = await db.listPushTokens(userId);
    if (tokens.length === 0) {
      // The usual reason a contact got nothing: they never opened the app on a phone that registered.
      logInfo(`[push] skip type=${n.type} reason=no_devices`);
      return;
    }
    // Only short text fields go out: FCM data values must be strings, and the
    // in-app list already holds the full payload.
    const data: Record<string, string> = { type: n.type };
    for (const [k, v] of Object.entries(n.data ?? {})) {
      if (typeof v === 'string' && v.length <= 200) data[k] = v;
    }
    const dead = await sender.send(tokens, { title: n.title, body: n.body, data });
    await Promise.all(dead.map((t) => db.deletePushToken(t)));
    if (dead.length > 0) logInfo(`[push] removed ${dead.length} dead device(s)`);
  } catch (e) {
    logError(`[push] failed type=${n.type} reason=${errorText(e)}`);
  }
}

/**
 * Tells everyone who follows this person (accepted contacts that have the app). Returns how many people it
 * reached: in the app, or on WhatsApp when that is more (one person can get both, so they are not added up).
 */
export async function notifyFollowers(
  db: Db,
  ownerId: string,
  contactIds: string[] | undefined,
  n: NewNotification,
): Promise<number> {
  try {
    const ids = await db.listContactUserIds(ownerId, contactIds);
    const [saved, whatsapp] = await Promise.all([
      Promise.all(ids.map((id) => notifyUser(db, id, n))),
      whatsappToContacts(db, ownerId, contactIds, n),
    ]);
    return Math.max(saved.filter(Boolean).length, whatsapp);
  } catch (e) {
    logError(`[notify] could not reach followers: ${errorText(e)}`);
    return 0;
  }
}

/** The updates a contact may get on WhatsApp: the same ones they get as a push. Never invitations or admin alerts. */
const WHATSAPP_TYPES = new Set<NotificationType>([
  'journey_started',
  'journey_arrived',
  'journey_cancelled',
  'journey_delayed',
  'journey_progress',
  'location_stale',
  'sos',
  'timer_expired',
  'timer_safe',
]);

/**
 * Sends the update on WhatsApp to the contacts who agreed to it (FR-NOT-16), people with or without the app.
 * The text is the notification's own title and body, which already keep to FR-NOT-11 (no coordinates, no
 * house numbers). Only counts and WhatsApp error codes are logged, never a number or the text.
 */
async function whatsappToContacts(
  db: Db,
  ownerId: string,
  contactIds: string[] | undefined,
  n: NewNotification,
): Promise<number> {
  const sender = getWhatsAppSender();
  if (!sender || !WHATSAPP_TYPES.has(n.type)) return 0;
  let sent = 0;
  try {
    const to = await db.listWhatsAppRecipients(ownerId, contactIds);
    if (to.length === 0) return 0;
    const params = [cleanParam(n.title, 120), cleanParam(n.body, 300)];
    const codes = new Map<string, number>();
    await Promise.all(
      to.map(async (r) => {
        const res = await sender.sendTemplate(r.waId, sender.updateTemplate, sender.language, params);
        if (res.ok) sent++;
        else codes.set(res.code, (codes.get(res.code) ?? 0) + 1);
      }),
    );
    const why = codes.size ? ` errors=${[...codes].map(([c, k]) => `${c}x${k}`).join(',')}` : '';
    logInfo(`[whatsapp] type=${n.type} sent=${sent} failed=${to.length - sent}${why}`);
  } catch (e) {
    logError(`[whatsapp] failed type=${n.type} reason=${errorText(e)}`);
  }
  return sent;
}

const IST = 'Asia/Kolkata';
const dayKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: IST });

/**
 * "6:45 PM" for a notification text (India time, since that is where trips happen).
 * A trip that ends on another day says which: "Tomorrow, 6:45 PM" or "Tue 28 Oct, 6:45 PM".
 */
export function clock(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: IST });
  if (dayKey(at) === dayKey(now)) return time;
  if (dayKey(at) === dayKey(new Date(now.getTime() + 24 * 60 * 60 * 1000))) return `Tomorrow, ${time}`;
  const date = at.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: IST });
  return `${date}, ${time}`;
}
