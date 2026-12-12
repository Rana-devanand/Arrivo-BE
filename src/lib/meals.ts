import type { Db } from '../db/types.js';
import { dueMeal, mealQuestion } from '../domain/meals.js';
import type { Journey, MealCheckin } from '../types.js';
import { errorText, logError, logInfo } from './log.js';
import { getPushSender } from './push.js';

/**
 * Asks the traveller whether they have eaten, once per meal per day (FR-NOT-17).
 * The question is a data-only push so the app can add its buttons (Done, Reply, Photo);
 * the same text is saved in the in-app list. Contacts are told only when the traveller answers.
 * Returns true when a question went out. Never throws.
 */
export async function maybeAskMeal(db: Db, journey: Journey, ownerId: string, nowMs = Date.now()): Promise<boolean> {
  try {
    const due = dueMeal(journey, nowMs);
    if (!due) return false;
    const checkin = await db.claimMealCheckin({
      journeyId: journey.id,
      ownerId,
      meal: due.meal,
      localDay: due.day,
      askedAt: new Date(nowMs).toISOString(),
    });
    if (!checkin) return false; // already asked today
    await deliverMealQuestion(db, journey.id, ownerId, checkin);
    logInfo(`[meal] asked meal=${due.meal} journey=${journey.id}`);
    return true;
  } catch (e) {
    logError(`[meal] failed: ${errorText(e)}`);
    return false;
  }
}

/** Saves the question in the traveller's list and pushes it to their phones, with the answer buttons. */
export async function deliverMealQuestion(db: Db, journeyId: string, ownerId: string, checkin: MealCheckin): Promise<number> {
  const title = mealQuestion(checkin.meal);
  const body = 'Tap to tell your contacts. You can also reply or send a photo.';
  try {
    await db.createNotification(ownerId, {
      type: 'meal_checkin',
      title,
      body,
      data: { journeyId, checkinId: checkin.id, meal: checkin.meal },
    });
  } catch (e) {
    logError(`[meal] could not save the notification: ${errorText(e)}`);
  }
  const sender = getPushSender();
  if (!sender) return 0;
  const tokens = await db.listPushTokens(ownerId);
  if (tokens.length === 0) return 0;
  const dead = await sender.send(tokens, {
    title,
    body,
    dataOnly: true,
    data: { type: 'meal_checkin', actions: 'meal_checkin', meal: checkin.meal, checkinId: checkin.id, journeyId },
  });
  await Promise.all(dead.map((t) => db.deletePushToken(t)));
  return tokens.length;
}
