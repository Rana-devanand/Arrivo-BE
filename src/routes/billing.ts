import { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

import {
  FAMILY_KEY,
  FAMILY_MEMBERS,
  LIMITS,
  PLAN_MONTHS,
  PLAN_NAMES,
  PLAN_TAGLINES,
  PLUS_KEYS,
  PRICES_USD_CENTS,
  planDetails,
  planFeatures,
  hasPlus,
} from '../domain/plans.js';
import {
  FREE_JOURNEYS,
  PASS_GROUPS,
  PASS_MONTHS,
  SINGLE_PASS,
  SINGLE_PRODUCT_KEY,
  packPriceCents,
  productKey,
  savePercent,
  type PassGroup,
} from '../domain/passes.js';
import { applyPassPayment, asChoice, cartOf, journeyAllowance, priceOf, readPassToken, readShopToken, signPassToken, signShopToken, type PassChoice } from '../lib/passes.js';
import type { Db } from '../db/types.js';
import { COUNTRIES } from '../domain/countries.js';
import { isLive } from '../domain/coupons.js';
import { applyDodoEvent, type DodoEvent } from '../lib/billingEvents.js';
import {
  createCheckoutSession,
  createPassCheckout,
  createPortalLink,
  hashTicket,
  newTicketToken,
  verifyWebhook,
  type BillingConfig,
} from '../lib/dodo.js';
import { AppError, badRequest, conflict, gone, notFound } from '../lib/errors.js';
import { logError } from '../lib/log.js';
import { notSetUp, type Payments } from '../lib/paymentMode.js';
import { createRatesProvider, type RatesProvider } from '../lib/rates.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';
import type { AuthUser } from '../types.js';

const planKey = z.enum(['monthly', 'sixMonths', 'yearly', 'familyYearly']);
const planSchema = z.object({ plan: planKey.default('yearly') });
/** An offer code: what an admin made (3 to 16 capital letters and digits), typed in any case. */
const couponCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{3,16}$/, 'That offer code does not look right.');
const checkoutSessionSchema = planSchema.extend({ coupon: couponCode.optional() });
const ticketSchema = checkoutSessionSchema;
/** What someone is buying: a pack of journeys, or one journey. */
const passChoiceSchema = z.object({
  kind: z.enum(['pack', 'single']),
  group: z.enum(['everyday', 'frequent']).optional(),
  months: z.number().int().optional(),
  journeys: z.number().int().optional(),
});
const shopCheckoutSchema = z.object({ token: z.string().min(20).max(2000), kind: z.enum(['pack', 'single', 'family']) });
const passTokenSchema = z.object({ token: z.string().min(20).max(2000) });
const checkoutSchema = z.object({
  ticket: z.string().min(20).max(100),
  plan: planKey.optional(),
  coupon: couponCode.optional(),
});

/** A pass from the app to the website lasts this long. */
const TICKET_MINUTES = 30;

/** The request body exactly as it arrived, kept by the JSON parser (see app.ts) for webhook signatures. */
export type WithRawBody = Request & { rawBody?: Buffer };

/**
 * Arrivo Plus. People pay on the Arrivo website through Dodo Payments, never in the app:
 *  1. the app asks for a ticket (POST /billing/ticket) and opens the website with it;
 *  2. the website turns the ticket into a Dodo checkout (POST /billing/checkout) and sends
 *     the person there to pay;
 *  3. Dodo tells us the result (POST /billing/webhook) and the plan switches on.
 * Steps 1 and 2 use the mode that is on at that moment. Step 3 uses the mode the payment was made in.
 */
export function billingRoutes(
  db: Db,
  /** Every subscription, also the test ones [db] hides while payments are live. */
  store: Db,
  payments: Payments,
  rates: RatesProvider = createRatesProvider(),
): Router {
  const r = Router();
  const auth = requireAuth(db);

  /** Whether this person may start paying for [plan] now. Returns the email the payment is made with. */
  async function assertCanSubscribe(billing: BillingConfig, user: Pick<AuthUser, 'id' | 'email'>, plan: z.infer<typeof planKey>): Promise<string> {
    if (!user.email) throw badRequest('Your account has no email address. Add one to subscribe.');
    if (plan === FAMILY_KEY && !billing.products.familyYearly) {
      throw new AppError(503, 'billing_unavailable', 'Arrivo Plus Family is not open yet. Please check back soon.');
    }
    const current = await db.getSubscription(user.id);
    if (current?.status === 'active' && hasPlus(current)) {
      throw conflict('You already have a paid plan. Use "Manage subscription" to change it.');
    }
    if (billing.mode === 'test') {
      // The one subscription row of a real customer is kept for their real subscription, even an ended one.
      const saved = await store.getSubscription(user.id);
      if (saved && payments.modeOf(saved) === 'live') {
        throw conflict('This account has had a real subscription, so it cannot buy a test one. Use another account to test.');
      }
    }
    return user.email;
  }

  /** An offer only counts while it is live: checked here, and again by Dodo, which takes the money off. */
  async function liveDiscountCode(billing: BillingConfig, coupon: string | undefined): Promise<string | undefined> {
    if (!coupon) return undefined;
    const offer = await db.getCouponByCode(coupon);
    // The discount exists only in the Dodo mode it was made in.
    if (!offer || !isLive(offer, new Date()) || payments.modeOf(offer) !== billing.mode) throw badRequest('This offer is not available any more.');
    return offer.code;
  }

  /** Opens a Dodo checkout for this person and plan, and returns where they pay. */
  async function startCheckout(billing: BillingConfig, userId: string, email: string, plan: z.infer<typeof planKey>, discountCode?: string): Promise<string> {
    const name = (await db.getDisplayName(userId)) || undefined;
    const session = await createCheckoutSession(billing, { planKey: plan, email, name, userId, discountCode });
    await db.recordCheckout({ userId, email, planKey: plan, sessionId: session.sessionId });
    return session.checkoutUrl;
  }

  /** The plans and what they cost, for the app and the website. Public. */
  r.get('/billing/plans', async (_req, res) => {
    const billing = await payments.onSale();
    const monthly = PRICES_USD_CENTS.monthly;
    res.json({
      currency: 'USD',
      available: billing !== null,
      plans: PLUS_KEYS.map((key) => {
        const months = PLAN_MONTHS[key];
        const price = PRICES_USD_CENTS[key];
        return {
          key,
          months,
          priceCents: price,
          perMonthCents: Math.round(price / months),
          savePercent: Math.max(0, Math.round((1 - price / (months * monthly)) * 100)),
        };
      }),
      free: { name: PLAN_NAMES.free, tagline: PLAN_TAGLINES.free, features: planFeatures('free'), ...LIMITS.free },
      plus: { name: PLAN_NAMES.plus, tagline: PLAN_TAGLINES.plus, features: planFeatures('plus'), ...LIMITS.plus },
      family: {
        key: FAMILY_KEY,
        name: PLAN_NAMES.family,
        tagline: PLAN_TAGLINES.family,
        features: planFeatures('family'),
        months: PLAN_MONTHS[FAMILY_KEY],
        priceCents: PRICES_USD_CENTS[FAMILY_KEY],
        members: FAMILY_MEMBERS,
        available: !!billing?.products.familyYearly,
        ...LIMITS.family,
      },
    });
  });

  /**
   * Exchange rates and the countries people can look prices up for. Public. Local prices are
   * estimates: people are charged in US dollars.
   */
  r.get('/billing/rates', async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ ...(await rates()), countries: COUNTRIES });
  });

  /** Which plan this person is on, and its limits. */
  r.get('/billing/me', auth, async (req, res) => {
    const user = userOf(req);
    const { plan, sub, via } = await planDetails(db, user.id);
    const used = (await db.listContacts(user.id)).length;
    const allowance = await journeyAllowance(db, user.id);
    // Plus through someone's Family: their plan's dates, not the member's own.
    const paid = via ? via.ownerSub : sub;
    const owner = via ? (await db.getDisplayName(via.ownerId)) || 'Your family' : null;
    res.json({
      plan,
      name: PLAN_NAMES[plan],
      planKey: paid?.planKey ?? null,
      status: paid?.status ?? null,
      intervalMonths: paid?.intervalMonths ?? null,
      // Paid time runs to this date; after a cancellation it is the last day of Plus.
      renewsAt: paid?.currentPeriodEnd ?? null,
      cancelled: paid?.status === 'cancelled' && hasPlus(paid),
      limits: LIMITS[plan],
      contactsUsed: used,
      // Only the person who pays can manage it.
      canManage: !via && !!sub?.dodoCustomerId,
      familyMemberOf: via ? { ownerName: owner } : null,
      // Journeys left (FR-BIL-13). `unlimited` is for subscribers from before journey passes.
      tools: {
        travel: allowance.unlimited || allowance.quota.passes.some(p => p.left > 0 && p.kind !== 'single'),
        insights: allowance.unlimited || allowance.quota.passes.some(p => p.left > 0 && p.kind === 'frequent'),
      },
      journeys: { unlimited: allowance.unlimited, ...allowance.quota },
    });
  });

  /**
   * Step 1: a pass to the website. Only a hash is stored; it works for 30 minutes and names
   * who is paying, so the website needs no sign-in and the address holds no password or token.
   */
  r.post(
    '/billing/ticket',
    rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    auth,
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const user = userOf(req);
      const { plan, coupon } = parse(ticketSchema, req.body ?? {});
      const email = await assertCanSubscribe(billing, user, plan);
      const discountCode = await liveDiscountCode(billing, coupon);
      const now = Date.now();
      await db.deleteExpiredBillingTickets(new Date(now).toISOString());
      const { token, hash } = newTicketToken();
      await db.createBillingTicket({
        tokenHash: hash,
        userId: user.id,
        email,
        planKey: plan,
        expiresAt: new Date(now + TICKET_MINUTES * 60_000).toISOString(),
      });
      res.status(201).json({ url: `${billing.siteUrl}/pricing?t=${token}&plan=${plan}${discountCode ? `&coupon=${discountCode}` : ''}`, expiresInMinutes: TICKET_MINUTES });
    },
  );

  /** Step 2 (called by the website): turn a ticket into a Dodo checkout and return where to pay. */
  r.post(
    '/billing/checkout',
    rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false }),
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const body = parse(checkoutSchema, req.body);
      const ticket = await db.getBillingTicket(hashTicket(body.ticket));
      if (!ticket || ticket.expiresAt < new Date().toISOString()) {
        throw gone('This link has expired. Open Arrivo and tap Upgrade again.');
      }
      const planKey = body.plan ?? ticket.planKey;
      res.status(201).json({ checkoutUrl: await startCheckout(billing, ticket.userId, ticket.email, planKey, await liveDiscountCode(billing, body.coupon)) });
    },
  );

  /**
   * The same checkout for someone signed in on the website (the account dashboard), with no ticket:
   * the Bearer token says who is paying. Only for the caller's own account, and never for someone
   * who already has a paid plan.
   */
  r.post(
    '/billing/checkout-session',
    rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    auth,
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const user = userOf(req);
      const { plan, coupon } = parse(checkoutSessionSchema, req.body ?? {});
      const email = await assertCanSubscribe(billing, user, plan);
      const discountCode = await liveDiscountCode(billing, coupon);
      res.status(201).json({ checkoutUrl: await startCheckout(billing, user.id, email, plan, discountCode) });
    },
  );

  /** The offers that are on right now, for signed-in people: the ones whose time has come and not gone. */
  r.get('/billing/offers', auth, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const now = new Date();
    const mode = await payments.mode();
    const live = (await db.listCoupons()).filter((c) => isLive(c, now) && payments.modeOf(c) === mode);
    res.json({ offers: live.map((c) => ({ code: c.code, title: c.title, percentOff: c.percentOff, endsAt: c.endsAt })) });
  });

  /** A link to Dodo's customer portal: cancel, change card, invoices. */
  r.post('/billing/portal', auth, async (req, res) => {
    const sub = await store.getSubscription(userOf(req).id);
    if (!sub?.dodoCustomerId) throw notFound('You have no subscription to manage.');
    // Managed where it was bought, whichever mode is on now.
    const billing = payments.modes[payments.modeOf(sub)];
    if (!billing) throw notSetUp();
    res.json({ url: await createPortalLink(billing, sub.dodoCustomerId, `${billing.siteUrl}/pricing/success`) });
  });

  /**
   * Journey passes (FR-BIL-13): journeys paid for once, no renewal. The prices and sizes for the app and the website.
   * Public. A pack size and duration combination is `available` only when its Dodo product is set up.
   */
  r.get('/billing/packs', async (_req, res) => {
    const billing = await payments.onSale();
    // Short: what is open can change when payments switch between test and live.
    res.set('Cache-Control', 'public, max-age=30');
    const groups = (Object.keys(PASS_GROUPS) as PassGroup[]).map((key) => {
      const g = PASS_GROUPS[key];
      return {
        key,
        name: g.name,
        tagline: g.tagline,
        journeys: g.journeys,
        periods: PASS_MONTHS.map((months) => ({
          months,
          prices: g.journeys.map((journeys) => {
            const choice = { group: key, months, journeys };
            const priceCents = packPriceCents(choice);
            return {
              journeys, priceCents, unitCents: Math.round(priceCents / journeys),
              savePercent: savePercent(choice),
              available: !!billing?.passProducts?.[productKey(choice)],
            };
          }),
        })),
      };
    });
    res.json({
      currency: 'USD',
      groups,
      single: { priceCents: SINGLE_PASS.cents, validMonths: SINGLE_PASS.validMonths, available: !!billing?.passProducts?.[SINGLE_PRODUCT_KEY] },
      freeLimit: FREE_JOURNEYS,
      family: {
        priceCents: PRICES_USD_CENTS[FAMILY_KEY], months: PLAN_MONTHS[FAMILY_KEY],
        members: FAMILY_MEMBERS, available: !!billing?.products.familyYearly,
      },
    });
  });

  /** Checks a choice, opens the Dodo checkout for it and returns where to pay. */
  async function startPassCheckout(billing: BillingConfig, userId: string, email: string, choice: PassChoice): Promise<string> {
    const cart = cartOf(billing, choice);
    if (!cart) throw new AppError(503, 'billing_unavailable', 'This pass is not open yet. Please check back soon.');
    const name = (await db.getDisplayName(userId)) || undefined;
    const label = choice.kind === 'single' ? 'single' : `${choice.group}:${choice.months}:${choice.journeys}`;
    return createPassCheckout(billing, { ...cart, email, name, userId, label });
  }

  function choiceOf(body: unknown): PassChoice {
    const choice = asChoice(parse(passChoiceSchema, body ?? {}));
    if (!choice) throw badRequest('That pass is not one we sell.');
    return choice;
  }

  /** Step 1 from the app: a signed pass to the website that says who is buying what. Nothing is stored. */
  r.post(
    '/billing/pass-ticket',
    rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    auth,
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const user = userOf(req);
      if (!user.email) throw badRequest('Your account has no email address. Add one to buy journeys.');
      const choice = choiceOf(req.body);
      if (!cartOf(billing, choice)) throw new AppError(503, 'billing_unavailable', 'This pass is not open yet. Please check back soon.');
      const token = signPassToken(billing, user.id, user.email, choice);
      res.status(201).json({ url: `${billing.siteUrl}/pricing?pass=${token}`, expiresInMinutes: 30 });
    },
  );

  /** Step 2 (called by the website): the signed pass becomes a Dodo checkout. */
  r.post(
    '/billing/pass-checkout',
    rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false }),
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const { token } = parse(passTokenSchema, req.body);
      // Signed with the key of the mode that was on when the app made it.
      const pass = payments.all().map((c) => readPassToken(c, token)).find((p) => p !== null);
      if (!pass) throw gone('This link has expired. Open Arrivo and choose your journeys again.');
      res.status(201).json({ checkoutUrl: await startPassCheckout(billing, pass.userId, pass.email, pass.choice), priceCents: priceOf(pass.choice) });
    },
  );

  /**
   * The app shows no prices: it opens the website with this link and the person chooses there. The token goes
   * after the # so it reaches no server log and no other site. It names who is buying and is not a sign-in.
   */
  r.post(
    '/billing/shop-ticket',
    rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    auth,
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const user = userOf(req);
      if (!user.email) throw badRequest('Your account has no email address. Add one to buy journeys.');
      res.status(201).json({ url: `${billing.siteUrl}/pricing#shop=${signShopToken(billing, user.id, user.email)}`, expiresInMinutes: TICKET_MINUTES });
    },
  );

  /** Called by the website: what the person chose there becomes a Dodo checkout. */
  r.post(
    '/billing/shop-checkout',
    rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false }),
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const { token, kind } = parse(shopCheckoutSchema, req.body);
      const buyer = payments.all().map((c) => readShopToken(c, token)).find((b) => b !== null);
      if (!buyer) throw gone('This link has expired. Open Arrivo and tap "Continue to website" again.');
      if (kind === 'family') {
        const email = await assertCanSubscribe(billing, { id: buyer.userId, email: buyer.email }, FAMILY_KEY);
        res.status(201).json({ checkoutUrl: await startCheckout(billing, buyer.userId, email, FAMILY_KEY) });
        return;
      }
      res.status(201).json({ checkoutUrl: await startPassCheckout(billing, buyer.userId, buyer.email, choiceOf(req.body)) });
    },
  );

  /** The same for someone signed in on the website: their own token says who is buying. */
  r.post(
    '/billing/pass-checkout-session',
    rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    auth,
    async (req, res) => {
      const billing = await payments.forNewPayment();
      const user = userOf(req);
      if (!user.email) throw badRequest('Your account has no email address. Add one to buy journeys.');
      res.status(201).json({ checkoutUrl: await startPassCheckout(billing, user.id, user.email, choiceOf(req.body)) });
    },
  );

  /**
   * Step 3: Dodo's report of what happened. Signed; anything unsigned is refused. Both modes report here, whichever
   * is on: each has its own secret, so the secret that fits says whether real money was paid.
   */
  r.post('/billing/webhook', async (req, res) => {
    if (payments.all().length === 0) throw notSetUp();
    const raw = (req as WithRawBody).rawBody;
    const h = req.headers;
    const signature = {
      id: h['webhook-id'] as string | undefined,
      timestamp: h['webhook-timestamp'] as string | undefined,
      signature: h['webhook-signature'] as string | undefined,
    };
    const billing = raw && payments.all().find((c) => verifyWebhook(raw, signature, c.webhookSecret));
    if (!billing) {
      logError('[billing] webhook refused: bad or missing signature');
      throw new AppError(401, 'unauthorized', 'Invalid signature');
    }
    const event = req.body as DodoEvent;
    // A payment for journeys makes a pass; everything else (subscription events) works as before.
    const result =
      event.type === 'payment.succeeded'
        ? await applyPassPayment(store, billing, event)
        : await applyDodoEvent(store, billing, event, Date.now(), payments.modes.untagged);
    // A 2xx tells Dodo not to retry. An event we cannot place is logged, not retried forever.
    res.status(200).json({ received: true, result });
  });

  return r;
}
