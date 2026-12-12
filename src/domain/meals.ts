import type { Journey, Meal } from '../types.js';

/** Meal check-ins are for long trips only (FR-NOT-17). */
export const MEAL_MIN_TRIP_MINUTES = 6 * 60;

/** Local clock windows, in minutes after midnight, in which a meal question may go out. */
export const MEAL_WINDOWS: Record<Meal, { from: number; to: number }> = {
  breakfast: { from: 8 * 60, to: 10 * 60 },
  lunch: { from: 12 * 60 + 30, to: 14 * 60 + 30 },
  dinner: { from: 19 * 60 + 30, to: 21 * 60 + 30 },
};

/** Not asked in the first minutes of a trip: the person has just set off. */
const QUIET_AFTER_START_MS = 30 * 60_000;

/** The traveller's own date and minute of the day, from the offset their phone reported (UTC when unknown). */
export function localClock(nowMs: number, offsetMinutes: number | null): { day: string; minutes: number } {
  const d = new Date(nowMs + (offsetMinutes ?? 0) * 60_000);
  return { day: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function plannedMinutes(j: Pick<Journey, 'startedAt' | 'expectedArrival'>): number {
  return (Date.parse(j.expectedArrival) - Date.parse(j.startedAt)) / 60_000;
}

/** Which meal is due right now for this journey, or null. */
export function dueMeal(
  j: Pick<Journey, 'mealCheckins' | 'tzOffsetMinutes' | 'startedAt' | 'expectedArrival' | 'status' | 'sharingPaused'>,
  nowMs: number,
): { meal: Meal; day: string } | null {
  if (!j.mealCheckins || j.sharingPaused) return null;
  if (j.status !== 'active' && j.status !== 'overdue') return null;
  if (plannedMinutes(j) < MEAL_MIN_TRIP_MINUTES) return null;
  if (nowMs - Date.parse(j.startedAt) < QUIET_AFTER_START_MS) return null;
  const { day, minutes } = localClock(nowMs, j.tzOffsetMinutes);
  for (const meal of ['breakfast', 'lunch', 'dinner'] as const) {
    const w = MEAL_WINDOWS[meal];
    if (minutes >= w.from && minutes < w.to) return { meal, day };
  }
  return null;
}

export const mealQuestion = (meal: Meal): string =>
  meal === 'breakfast' ? 'Have you had breakfast?' : meal === 'lunch' ? 'Have you had lunch?' : 'Have you had dinner?';
