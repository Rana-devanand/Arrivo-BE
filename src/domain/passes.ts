import type { JourneyPass, PassKind } from '../types.js';

/**
 * Journey passes (FR-BIL-13). People pay once, with no renewal, for a number of journeys they can use
 * for a number of months. After that they can buy a new pass, or single journeys.
 *
 * Every price here is a placeholder to confirm (SRS decision D11). They are US cents per journey, tax
 * inclusive, and must equal the price of the matching Dodo product (the cart is that product times the
 * number of journeys). The app and the website read them from `GET /v1/billing/packs`, so this is the
 * only place to change.
 */
export const PASS_MONTHS = [1, 6, 12] as const;
export type PassMonths = (typeof PASS_MONTHS)[number];

export type PassGroup = 'everyday' | 'frequent';

export const PASS_GROUPS: Record<PassGroup, { name: string; tagline: string; journeys: readonly number[] }> = {
  everyday: {
    name: 'Everyday trips',
    tagline: 'For the journeys that matter most to you.',
    journeys: [5, 10, 20],
  },
  frequent: {
    name: 'Frequent travellers',
    tagline: 'For people who are on the road all the time.',
    journeys: [50, 100, 200],
  },
};

/** What one journey costs inside a pack, in US cents, by group and how long the pack lasts. */
export const UNIT_CENTS: Record<PassGroup, Record<PassMonths, number>> = {
  everyday: { 1: 60, 6: 50, 12: 40 },
  frequent: { 1: 40, 6: 33, 12: 27 },
};

/** One journey bought on its own. */
export const SINGLE_PASS = { cents: 149, validMonths: 12 } as const;

/** Journeys everyone gets every calendar month (UTC) without paying. */
export const FREE_JOURNEYS_PER_MONTH = 2;

export interface PackChoice {
  group: PassGroup;
  months: PassMonths;
  journeys: number;
}

export const isPassMonths = (n: number): n is PassMonths => (PASS_MONTHS as readonly number[]).includes(n);

export function isValidPack(c: { group: string; months: number; journeys: number }): c is PackChoice {
  const g = PASS_GROUPS[c.group as PassGroup];
  return !!g && isPassMonths(c.months) && g.journeys.includes(c.journeys);
}

export const packPriceCents = (c: PackChoice): number => UNIT_CENTS[c.group][c.months] * c.journeys;

/** The key of the Dodo product that sells one journey of this group for this many months. */
export const productKey = (group: PassGroup, months: PassMonths): string => `${group}:${months}`;
export const SINGLE_PRODUCT_KEY = 'single';

/** Savings against paying for the same journeys one month at a time, in whole percent. */
export const savePercent = (group: PassGroup, months: PassMonths): number =>
  Math.max(0, Math.round((1 - UNIT_CENTS[group][months] / UNIT_CENTS[group][1]) * 100));

export function addMonths(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

export const monthStartIso = (now: Date): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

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
  const freeLeft = Math.max(0, FREE_JOURNEYS_PER_MONTH - freeUsed);
  const nextExpiry = live.map((u) => u.expiresAt).sort()[0] ?? null;
  return { freeLimit: FREE_JOURNEYS_PER_MONTH, freeLeft, passLeft, total: freeLeft + passLeft, nextExpiry, passes: usage };
}

/**
 * Where the next journey comes from: the free journeys of the month first (they do not carry over), then
 * the pass that runs out of time soonest. Null when there is nothing left.
 */
export function chooseCredit(q: Quota): { passId: string | null } | null {
  if (q.freeLeft > 0) return { passId: null };
  const next = q.passes.filter((u) => u.left > 0).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))[0];
  return next ? { passId: next.id } : null;
}
