import { randomUUID } from 'node:crypto';

import { Router } from 'express';
import { z } from 'zod';

import type { Db } from '../db/types.js';
import { timerAlertId } from '../jobs/safetyTimers.js';
import { AppError, conflict } from '../lib/errors.js';
import { errorText, logError } from '../lib/log.js';
import { notifyFollowers } from '../lib/notify.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';
import type { SafetyTimer } from '../types.js';

const timerSchema = z.object({
  minutes: z.number().int().min(5).max(240),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  locatedAt: z.string().datetime({ offset: true }).optional(),
});

/** `secondsLeft` lets the phone count down correctly when its own clock is wrong. */
const timerJson = (t: SafetyTimer | null) => ({
  endsAt: t?.endsAt ?? null,
  alertedAt: t?.alertedAt ?? null,
  secondsLeft: t ? Math.round((Date.parse(t.endsAt) - Date.now()) / 1000) : null,
});

const sosSchema = z.object({
  journeyId: z.string().min(1).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  /** When the phone was at that place. An old position must not look like a new one. */
  locatedAt: z.string().datetime({ offset: true }).optional(),
});

export function safetyRoutes(db: Db): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.get('/safety/timer', async (req, res) => {
    res.json(timerJson(await db.getSafetyTimer(userOf(req).id)));
  });

  /** Starts the timer. Without an accepted contact there is nobody to tell, so it is refused. */
  r.post('/safety/timer', async (req, res) => {
    const user = userOf(req);
    const { minutes, lat, lng, locatedAt } = parse(timerSchema, req.body);
    if (!(await db.listContacts(user.id)).some((c) => c.status === 'accepted')) {
      throw conflict('Add a trusted contact first. The timer has nobody to tell.');
    }
    const known = lat !== undefined && lng !== undefined;
    const timer = {
      ownerId: user.id,
      endsAt: new Date(Date.now() + minutes * 60_000).toISOString(),
      lat: known ? lat : null,
      lng: known ? lng : null,
      locatedAt: known ? (locatedAt ?? null) : null,
    };
    await db.setSafetyTimer(timer);
    res.status(201).json(timerJson({ ...timer, alertedAt: null }));
  });

  /** "I'm safe": stops the timer. If the contacts were already told, they are told this too. */
  r.delete('/safety/timer', async (req, res) => {
    const user = userOf(req);
    const stopped = await db.clearSafetyTimer(user.id);
    if (stopped?.alertedAt) {
      const who = (await db.getDisplayName(user.id).catch(() => '')) || user.displayName || 'Someone';
      await notifyFollowers(db, user.id, undefined, {
        type: 'timer_safe',
        title: `${who} is safe`,
        body: `${who} checked in after their safety timer ran out.`,
        data: { sosId: timerAlertId(stopped) },
      });
    }
    res.status(204).end();
  });

  /**
   * SOS: records it and alerts every accepted contact. The alert must go out whatever else goes wrong, so a
   * journey that is gone or a record that could not be saved never stops it. `reached` is how many people
   * were really alerted; when nobody could be, the answer is an error and never "sent".
   */
  r.post('/safety/sos', async (req, res) => {
    const user = userOf(req);
    const body = parse(sosSchema, req.body);
    const contacts = (await db.listContacts(user.id)).filter((c) => c.status === 'accepted');

    const journey = body.journeyId ? await db.getJourney(user.id, body.journeyId).catch(() => null) : null;
    const at = body.lat !== undefined && body.lng !== undefined ? { lat: body.lat, lng: body.lng } : null;
    const event = await db
      .createSos(user.id, { journeyId: journey?.id ?? null, lat: at?.lat ?? null, lng: at?.lng ?? null })
      .catch((e: unknown) => {
        logError(`[sos] could not record it: ${errorText(e)}`);
        return { id: randomUUID(), journeyId: journey?.id ?? null, createdAt: new Date().toISOString() };
      });
    if (contacts.length === 0) {
      res.status(201).json({ ...event, contactsToAlert: 0, reached: 0, delivery: 'no_contacts' });
      return;
    }

    const profile = await db.upsertProfile(user).catch(() => null);
    const who = profile?.displayName || user.displayName || 'Someone';
    const reached = await notifyFollowers(db, user.id, undefined, {
      type: 'sos',
      title: `SOS from ${who}`,
      body: `${who} pressed the SOS button and may need help. Try calling now.`,
      // Only strings go out in a push: the place and the phone number stay in the app's own list.
      data: {
        sosId: event.id,
        journeyId: event.journeyId,
        lat: at?.lat ?? null,
        lng: at?.lng ?? null,
        caller: { name: who, phone: profile?.phone ?? null, locatedAt: at ? (body.locatedAt ?? null) : null },
      },
    });
    if (reached === 0) {
      throw new AppError(503, 'sos_not_delivered', 'We could not alert your contacts. Try again, or call someone now.');
    }
    res.status(201).json({ ...event, contactsToAlert: contacts.length, reached, delivery: 'sent' });
  });

  return r;
}
