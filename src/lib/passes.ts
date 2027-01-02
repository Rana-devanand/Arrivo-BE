import { createHmac, timingSafeEqual } from 'node:crypto';

import { buildQuota, isValidPack, packPriceCents, addMonths, productKey, SINGLE_PASS, SINGLE_PRODUCT_KEY, type PackChoice, type Quota } from '../domain/passes.js';
import { subscriptionPlanDetails } from '../domain/plans.js';
import type { Db } from '../db/types.js';
import type { PassKind } from '../types.js';
import type { BillingConfig } from './dodo.js';
import { logInfo } from './log.js';

/** What someone may start now. Subscribers from before journey passes are not limited. */
export async function journeyAllowance(db: Db, userId: string, now = new Date()): Promise<{ unlimited: boolean; quota: Quota }> {
  const [passes, usedByPass, freeUsed, sub] = await Promise.all([
    db.listJourneyPasses(userId),
    db.countJourneysByPass(userId),
    db.countFreeJourneysSince(userId, new Date(0).toISOString()),
    subscriptionPlanDetails(db, userId, now.getTime()),
  ]);
  return { unlimited: sub.plan !== 'free', quota: buildQuota(passes, usedByPass, freeUsed, now) };
}

/** What someone buys: a pack, or one journey. */
export type PassChoice = ({ kind: 'pack' } & PackChoice) | { kind: 'single' };

export function priceOf(c: PassChoice): number {
  return c.kind === 'single' ? SINGLE_PASS.cents : packPriceCents(c);
}

/** The Dodo product and how many of it go in the cart. */
export function cartOf(cfg: BillingConfig, c: PassChoice): { productId: string; quantity: number } | null {
  const key = c.kind === 'single' ? SINGLE_PRODUCT_KEY : productKey(c);
  const productId = cfg.passProducts?.[key];
  return productId ? { productId, quantity: 1 } : null;
}

// ---- A pass from the app to the website, with no database row ------------------------------------------

const TOKEN_MINUTES = 30;

const keyOf = (cfg: BillingConfig) => createHmac('sha256', cfg.apiKey).update('arrivo-pass-token').digest();
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function signed(cfg: BillingConfig, payload: Record<string, unknown>): string {
  const body = b64(JSON.stringify(payload));
  return `${body}.${b64(createHmac('sha256', keyOf(cfg)).update(body).digest())}`;
}

/** What a token says, or null when it was changed, is not ours, or its time is up. */
function readSigned(cfg: BillingConfig, token: string, nowMs: number): { u: string; e: string; c?: unknown; s?: unknown } | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', keyOf(cfg)).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u?: unknown; e?: unknown; c?: unknown; s?: unknown; x?: unknown };
    if (typeof v.u !== 'string' || typeof v.e !== 'string' || typeof v.x !== 'number' || v.x < nowMs) return null;
    return { u: v.u, e: v.e, c: v.c, s: v.s };
  } catch {
    return null;
  }
}

/** Says who is buying what, signed so it cannot be changed on the way. Lasts 30 minutes. */
export function signPassToken(cfg: BillingConfig, userId: string, email: string, choice: PassChoice, nowMs = Date.now()): string {
  return signed(cfg, { u: userId, e: email, c: choice, x: nowMs + TOKEN_MINUTES * 60_000 });
}

export function readPassToken(cfg: BillingConfig, token: string, nowMs = Date.now()): { userId: string; email: string; choice: PassChoice } | null {
  const v = readSigned(cfg, token, nowMs);
  const choice = v && asChoice(v.c);
  return v && choice ? { userId: v.u, email: v.e, choice } : null;
}

/**
 * Says only who is buying: the app opens the website with it and the person chooses there. It can start a
 * payment for that person and nothing else, so it is no sign-in. Signed and timed like a pass token, and
 * marked `s` so neither kind is taken for the other.
 */
export function signShopToken(cfg: BillingConfig, userId: string, email: string, nowMs = Date.now()): string {
  return signed(cfg, { u: userId, e: email, s: 1, x: nowMs + TOKEN_MINUTES * 60_000 });
}

export function readShopToken(cfg: BillingConfig, token: string, nowMs = Date.now()): { userId: string; email: string } | null {
  const v = readSigned(cfg, token, nowMs);
  return v && v.s === 1 ? { userId: v.u, email: v.e } : null;
}

/** Accepts only a real pack or a single journey. */
export function asChoice(v: unknown): PassChoice | null {
  const c = v as { kind?: unknown; group?: unknown; months?: unknown; journeys?: unknown } | null;
  if (!c || typeof c !== 'object') return null;
  if (c.kind === 'single') return { kind: 'single' };
  if (c.kind === 'pack' && typeof c.group === 'string' && typeof c.months === 'number' && typeof c.journeys === 'number') {
    const pack = { group: c.group, months: c.months, journeys: c.journeys };
    return isValidPack(pack) ? { kind: 'pack', ...pack } : null;
  }
  return null;
}

// ---- Dodo says a payment went through ------------------------------------------------------------------

export type PaymentResult = 'created' | 'duplicate' | 'ignored' | 'unmatched';

/**
 * A successful payment for journeys makes a pass. What was bought is read from the product and quantity
 * Dodo reports, never from our own metadata alone; the person comes from our `user_id` metadata.
 */
export async function applyPassPayment(
  db: Db,
  cfg: BillingConfig,
  event: { type?: string; data?: Record<string, any> },
  now = new Date(),
): Promise<PaymentResult> {
  if (event.type !== 'payment.succeeded') return 'ignored';
  const data = event.data ?? {};
  if (data.metadata?.kind !== 'pass') return 'ignored';
  const userId = typeof data.metadata?.user_id === 'string' ? (data.metadata.user_id as string) : null;
  const paymentId = typeof data.payment_id === 'string' ? (data.payment_id as string) : null;
  if (!userId || !paymentId) {
    logInfo('[billing] a journey payment could not be tied to a person');
    return 'unmatched';
  }
  const item = Array.isArray(data.product_cart) ? (data.product_cart[0] as { product_id?: unknown; quantity?: unknown } | undefined) : undefined;
  const key = Object.entries(cfg.passProducts ?? {}).find(([, id]) => id === item?.product_id)?.[0];
  const quantity = typeof item?.quantity === 'number' ? item.quantity : 0;
  if (!key || quantity < 1 || (key === SINGLE_PRODUCT_KEY && quantity !== 1)) {
    logInfo('[billing] a journey payment had an unknown product');
    return 'ignored';
  }

  let kind: PassKind;
  let months: number;
  let journeys: number;
  if (key === SINGLE_PRODUCT_KEY) {
    kind = 'single';
    months = SINGLE_PASS.validMonths;
    journeys = 1;
  } else {
    // Honor in-flight legacy per-journey checkouts while their IDs remain configured.
    const [group, m, size] = key.split(':');
    if (size !== undefined && quantity !== 1) return 'ignored';
    const pack = { group: group ?? '', months: Number(m), journeys: size === undefined ? quantity : Number(size) };
    if (!isValidPack(pack)) {
      logInfo('[billing] a journey payment had a pack size we do not sell');
      return 'ignored';
    }
    kind = pack.group;
    months = pack.months;
    journeys = pack.journeys;
  }
  const paid = typeof data.total_amount === 'number' && Number.isFinite(data.total_amount) ? Math.round(data.total_amount) : 0;
  const { created } = await db.createJourneyPass({
    userId,
    kind,
    months,
    journeys,
    amountCents: paid,
    paymentId,
    paymentMode: cfg.mode,
    startsAt: now.toISOString(),
    expiresAt: addMonths(now, months).toISOString(),
  });
  logInfo(`[billing] journey pass ${created ? 'created' : 'already saved'} (${kind}, ${journeys} journeys, ${months} months)`);
  return created ? 'created' : 'duplicate';
}
