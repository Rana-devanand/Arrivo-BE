import { Router } from 'express';
import { z } from 'zod';

import type { Db } from '../db/types.js';
import type { Cloudinary } from '../lib/cloudinary.js';
import { badRequest, notFound } from '../lib/errors.js';
import { logInfo } from '../lib/log.js';
import { notifyFollowers } from '../lib/notify.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';
import type { Meal, MealAnswerKind } from '../types.js';

const answerSchema = z
  .object({
    answer: z.enum(['ate', 'reply', 'photo']),
    text: z.string().trim().max(300).optional(),
    photoUrl: z.string().url().max(500).optional(),
    answeredAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine((v) => v.answer !== 'reply' || Boolean(v.text), { message: 'A reply needs some text.', path: ['text'] })
  .refine((v) => v.answer !== 'photo' || Boolean(v.photoUrl), { message: 'A photo answer needs the photo.', path: ['photoUrl'] });

const idSchema = z.object({ id: z.string().uuid() });

function line(who: string, meal: Meal, kind: MealAnswerKind, text: string | null): { title: string; body: string } {
  if (kind === 'photo') return { title: `${who} shared a photo of their ${meal}`, body: 'Open Arrivo to see it.' };
  if (kind === 'reply') return { title: `${who} about ${meal}`, body: text ?? '' };
  return { title: `${who} has had ${meal}`, body: 'They answered the meal check-in.' };
}

/** The traveller's answers to "have you had lunch?" and the photo permit. Only the owner can answer. */
export function mealRoutes(db: Db, opts: { photos: Cloudinary }): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.post('/meal-checkins/photo-ticket', (req, res) => {
    res.json(opts.photos.ticket(userOf(req).id, 'meal'));
  });

  r.post('/meal-checkins/:id/answer', async (req, res) => {
    const user = userOf(req);
    const { id } = parse(idSchema, req.params);
    const body = parse(answerSchema, req.body);
    if (body.photoUrl && !opts.photos.isOwnMeal(body.photoUrl, user.id)) {
      throw badRequest('That photo is not valid. Take it again from the app.');
    }
    const before = await db.getMealCheckin(id);
    // A question that is not yours looks the same as one that does not exist.
    if (!before || before.ownerId !== user.id) throw notFound('That question was not found.');
    const now = Date.now();
    const at = body.answeredAt ? Date.parse(body.answeredAt) : NaN;
    const answeredAt = Number.isFinite(at) && at <= now + 5 * 60_000 && at >= now - 3 * 24 * 3_600_000 ? new Date(at) : new Date(now);

    const repeat =
      before.answer === body.answer && (body.answer === 'ate' || (body.answer === 'reply' && before.replyText === body.text));
    const saved = await db.recordMealAnswer(id, user.id, {
      answer: body.answer,
      replyText: body.answer === 'reply' ? (body.text ?? null) : null,
      photoUrl: body.answer === 'photo' ? (body.photoUrl ?? null) : null,
      answeredAt: answeredAt.toISOString(),
    });
    if (!saved) throw notFound('That question was not found.');

    // A repeated tap (a phone that retries) saves again but does not tell the contacts twice.
    if (!repeat) {
      const journey = await db.getJourney(user.id, saved.journeyId);
      const who = (await db.getDisplayName(user.id)) || user.displayName || 'Someone';
      const text = line(who, saved.meal, body.answer, body.text ?? null);
      await notifyFollowers(db, user.id, journey?.contactIds, {
        type: 'meal_answer',
        ...text,
        data: {
          journeyId: saved.journeyId,
          meal: saved.meal,
          kind: body.answer,
          ...(body.answer === 'photo' && saved.photoUrl ? { photoUrl: saved.photoUrl } : {}),
        },
      });
    }
    logInfo(`[meal] answered user=${user.id} meal=${saved.meal} kind=${body.answer} repeat=${repeat}`);
    res.json({ id: saved.id, meal: saved.meal, answer: saved.answer });
  });

  return r;
}
