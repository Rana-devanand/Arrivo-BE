import type { JourneyPass, PassKind } from '../types.js';

/**
 * Journey passes (FR-BIL-13). People pay once, with no renewal, for a number of journeys they can use
 * for a number of months. After that they can buy a new pass, or single journeys.
 */
export const PASS_MONTHS = [1, 6, 12] as const;
export type PassMonths = (typeof PASS_MONTHS)[number];

export type PassGroup = 'everyday' | 'frequent';

export const PASS_GROUPS: Record<PassGroup, { name: string; tagline: string; journeys: readonly number[] }> = {
  everyday: {
    name: 'Explorer',
    tagline: 'For the journeys that matter most to you.',
    journeys: [5, 10, 20],
  },
  frequent: {
    name: 'Pro',
    tagline: 'For people who are on the road all the time.',
    journeys: [50, 100, 200],
  },
};

/** Total USD cents by validity, in the same order as each group's journey counts. */
const TOTALS: Record<PassGroup, Record<PassMonths, [number, number, number]>> = {
  everyday: { 1: [900, 1900, 2900], 6: [700, 1700, 2700], 12: [500, 1500, 2500] },
  frequent: { 1: [4900, 7900, 12900], 6: [4500, 7300, 12000], 12: [4100, 6900, 11000] },
};

/** One journey bought on its own. */
export const SINGLE_PASS = { cents: 149, validMonths: 12 } as const;

/** Journeys everyone gets once without paying. */
export const FREE_JOURNEYS = 2;

export interface PackChoice {
  group: PassGroup;
  months: PassMonths;
  journeys: number;
}

export const isPassMonths = (n: number): n is PassMonths => (PASS_MONTHS as readonly number[]).includes(n);

export function isValidPack(c: { group: string; months: number; journeys: number }): c is PackChoice {
  const g = PASS_GROUPS[c.group as PassGroup];
  return Object.hasOwn(PASS_GROUPS, c.group) && isPassMonths(c.months) && g.journeys.includes(c.journeys);
}

export const packPriceCents = (c: PackChoice): number =>
  TOTALS[c.group][c.months][PASS_GROUPS[c.group].journeys.indexOf(c.journeys)]!;

export const productKey = (c: PackChoice): string => `${c.group}:${c.months}:${c.journeys}`;
export const SINGLE_PRODUCT_KEY = 'single';

export const savePercent = (c: PackChoice): number =>
  Math.max(0, Math.round((1 - packPriceCents(c) / packPriceCents({ ...c, months: 1 })) * 100));

export function addMonths(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}


export interface PassUsage {
  id: string;
  kind: PassKind;
  journeys: number;
  used: number;
  left: number;
  expiresAt: string;
  expired: boolean;
}

export interface Quota {
  freeLimit: number;
  freeLeft: number;
  /** Journeys still to use on passes that have not run out of time. */
  passLeft: number;
  total: number;
  /** When the next pass that still has journeys runs out of time. */
  nextExpiry: string | null;
  passes: PassUsage[];
}

export function buildQuota(passes: JourneyPass[], usedByPass: Record<string, number>, freeUsed: number, now = new Date()): Quota {
  const usage: PassUsage[] = passes.map((p) => {
    const used = Math.min(usedByPass[p.id] ?? 0, p.journeys);
    const expired = Date.parse(p.expiresAt) <= now.getTime();
    return { id: p.id, kind: p.kind, journeys: p.journeys, used, left: expired ? 0 : p.journeys - used, expiresAt: p.expiresAt, expired };
  });
  const live = usage.filter((u) => u.left > 0);
  const passLeft = live.reduce((n, u) => n + u.left, 0);
  const freeLeft = Math.max(0, FREE_JOURNEYS - freeUsed);
  const nextExpiry = live.map((u) => u.expiresAt).sort()[0] ?? null;
  return { freeLimit: FREE_JOURNEYS, freeLeft, passLeft, total: freeLeft + passLeft, nextExpiry, passes: usage };
}

/**
 * Where the next journey comes from: the free journeys first, then
 * the pass that runs out of time soonest. Null when there is nothing left.
 */
export function chooseCredit(q: Quota): { passId: string | null } | null {
  if (q.freeLeft > 0) return { passId: null };
  const next = q.passes.filter((u) => u.left > 0).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))[0];
  return next ? { passId: next.id } : null;
}
