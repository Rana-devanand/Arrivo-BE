import type { Db } from '../db/types.js';
import type { PaymentMode, SystemSetting } from '../types.js';
import type { BillingConfig } from './dodo.js';
import { AppError } from './errors.js';
import { errorText, logError } from './log.js';

/** The Dodo settings of both modes. Which one new payments use is `system_setting.live_payments` in the database. */
export interface BillingModes {
  /** Null while that mode's keys are not complete. */
  test: BillingConfig | null;
  live: BillingConfig | null;
  /** What still has to be set on the server before a mode can be switched on (names only, never values). */
  missing: Record<PaymentMode, string[]>;
  /** The mode of records from before modes were saved with them: test, as nothing was sold live before that. */
  untagged: PaymentMode;
}

/** A server that knows one mode only. */
export const onlyMode = (cfg: BillingConfig | null): BillingModes => ({
  test: cfg?.mode === 'test' ? cfg : null,
  live: cfg?.mode === 'live' ? cfg : null,
  missing: { test: cfg?.mode === 'test' ? [] : ['DODO_TEST_API_KEY'], live: cfg?.mode === 'live' ? [] : ['DODO_LIVE_API_KEY'] },
  untagged: cfg?.mode ?? 'test',
});

/** How long the setting is remembered where it is read often. Starting a payment always reads it fresh. */
export const SETTING_MS = 10_000;
/** While the database does not answer, the last known setting is good for this long. Then nobody can start a payment. */
export const LAST_KNOWN_MS = 5 * 60_000;

export interface Payments {
  readonly modes: BillingModes;
  /** The setting as it is in the database now. Throws when it cannot be read. */
  setting(): Promise<SystemSetting>;
  save(live: boolean, adminId: string): Promise<SystemSetting>;
  /** The mode now, at most a few seconds old. Null when it is not known: then nothing counts as test or live. */
  mode(): Promise<PaymentMode | null>;
  /** What is on sale now, for lists and prices. Null when payments are off. */
  onSale(): Promise<BillingConfig | null>;
  /** The Dodo settings to start a payment with. Throws when payments are off or the mode is not known. */
  forNewPayment(): Promise<BillingConfig>;
  /** Every mode that is set up. */
  all(): BillingConfig[];
  modeOf(record: { paymentMode?: PaymentMode | null }): PaymentMode;
}

export const notSetUp = () => new AppError(503, 'billing_unavailable', 'Paid plans are not open yet. Please check back soon.');

export function createPayments(db: Pick<Db, 'getSystemSetting' | 'setLivePayments'>, modes: BillingModes, now: () => number = Date.now): Payments {
  let known: { live: boolean; at: number } | null = null;
  const nameOf = (live: boolean): PaymentMode => (live ? 'live' : 'test');

  async function setting(): Promise<SystemSetting> {
    const s = await db.getSystemSetting();
    // A missing row is not read as "test": that would let anybody pay with a test card.
    if (!s) throw new AppError(500, 'db_error', 'read system setting failed', { reason: 'system_setting has no row' });
    known = { live: s.livePayments, at: now() };
    return s;
  }

  async function read(maxAgeMs: number): Promise<PaymentMode | null> {
    if (known && now() - known.at < maxAgeMs) return nameOf(known.live);
    try {
      return nameOf((await setting()).livePayments);
    } catch (e) {
      const reason = e instanceof AppError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      logError(`[billing] could not read live_payments: ${reason ?? errorText(e)}`);
      return known && now() - known.at < LAST_KNOWN_MS ? nameOf(known.live) : null;
    }
  }

  const mode = () => read(SETTING_MS);
  return {
    modes,
    setting,
    async save(live, adminId) {
      const s = await db.setLivePayments(live, adminId);
      known = { live: s.livePayments, at: now() };
      return s;
    },
    mode,
    async onSale() {
      if (!modes.test && !modes.live) return null;
      const m = await mode();
      return m && modes[m];
    },
    async forNewPayment() {
      if (!modes.test && !modes.live) throw notSetUp();
      const m = await read(0);
      if (!m) throw new AppError(503, 'billing_unavailable', 'Payments are not available right now. Try again in a moment.');
      const cfg = modes[m];
      if (!cfg) {
        logError(`[billing] ${m} payments are switched on but not set up: ${modes.missing[m].join(', ')}`);
        throw notSetUp();
      }
      return cfg;
    },
    all: () => [modes.live, modes.test].filter((c): c is BillingConfig => c !== null),
    modeOf: (record) => record.paymentMode ?? modes.untagged,
  };
}

/**
 * The database as everything that decides what someone may do sees it: what was paid in test mode counts only
 * while test mode is on. What was paid with real money always counts. Billing itself (webhooks, the customer
 * portal) uses the plain database, because it has to find every subscription.
 */
export function withPaidAccess(db: Db, payments: Payments): Db {
  const counts = async (record: { paymentMode?: PaymentMode | null }) => payments.modeOf(record) === 'live' || (await payments.mode()) === 'test';
  const paid: Pick<Db, 'getSubscription' | 'listJourneyPasses'> = {
    async getSubscription(userId) {
      const sub = await db.getSubscription(userId);
      return sub && (await counts(sub)) ? sub : null;
    },
    async listJourneyPasses(userId) {
      const passes = await db.listJourneyPasses(userId);
      const keep = await Promise.all(passes.map(counts));
      return passes.filter((_, i) => keep[i]);
    },
  };
  return new Proxy(db, {
    get(target, name) {
      const own = (paid as Record<PropertyKey, unknown>)[name];
      if (own) return own;
      const value = (target as unknown as Record<PropertyKey, unknown>)[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
