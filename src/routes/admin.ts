import { Router, type RequestHandler } from 'express';
import { z } from 'zod';

import type { Db } from '../db/types.js';
import { MAX_COUPON_DAYS, couponView } from '../domain/coupons.js';
import { MEAL_WINDOWS, localClock } from '../domain/meals.js';
import { clip } from '../lib/wiki.js';
import { createDiscount, deleteDiscount, listPayments } from '../lib/dodo.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { errorText, logError, logInfo } from '../lib/log.js';
import { deliverPlaceAlert, getLandmarkSource } from '../lib/landmarks.js';
import { deliverMealQuestion } from '../lib/meals.js';
import { notifyFollowers, notifyUser } from '../lib/notify.js';
import type { Payments } from '../lib/paymentMode.js';
import { getPushSender, tokenTag } from '../lib/push.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';
import type { AdminNotificationRow, Journey, SystemSetting } from '../types.js';

/**
 * Only profiles with user_role = ADMIN. The role is read from the database on every
 * request, so taking it away in the SQL editor works at once.
 */
function requireAdmin(db: Db): RequestHandler {
  return async (req, _res, next) => {
    const me = await db.upsertProfile(userOf(req));
    if (me.role !== 'ADMIN') throw forbidden('Only administrators can open this.');
    next();
  };
}

/** What the dashboard shows of a journey: no coordinates, route, photo or tokens. */
const adminJourney = (j: Journey) => ({
  id: j.id,
  originName: j.originName,
  destinationName: j.destinationName,
  mode: j.mode,
  status: j.status,
  startedAt: j.startedAt,
  expectedArrival: j.expectedArrival,
  arrivedAt: j.arrivedAt,
  endedAt: j.endedAt,
  distanceKm: j.distanceKm,
  vehicle: j.vehicle,
  contactCount: j.contactIds.length,
});

const limitSchema = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(300) });
/** Newest journeys and notifications the activity view reads. */
const JOURNEY_LIMIT = 1000;
const NOTIFICATION_SCAN = 5000;

/**
 * Where the traveller was when it went out, by name: the coarse place of a progress
 * update, the start of a "started", the destination of an "arrived". Else unknown.
 */
function placeOf(n: AdminNotificationRow, j: Journey | undefined): string | null {
  if (n.place) return n.place;
  if (!j) return null;
  if (n.type === 'journey_started') return j.originName || null;
  if (n.type === 'journey_arrived') return j.destinationName || null;
  return null;
}

const couponSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,16}$/, 'The code is 3 to 16 capital letters or digits.'),
  title: z.string().trim().min(3, 'Give the offer a name.').max(60),
  percentOff: z.coerce.number().int().min(1, 'The discount is 1 to 90 percent.').max(90, 'The discount is 1 to 90 percent.'),
  startsAt: z.string().datetime({ offset: true }).optional(),
  endsAt: z.string().datetime({ offset: true }),
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A test push: to one person's phones (all of them, or the one picked) or to a token pasted in. The token itself is
 * only ever read here, never returned or logged.
 */
const mealTestSchema = z.object({
  userId: z.string().min(1).max(100),
  meal: z.enum(['breakfast', 'lunch', 'dinner']).optional(),
});

const placeTestSchema = z.object({
  userId: z.string().min(1).max(100),
  /** The Wikipedia article to use, e.g. "Taj Mahal". */
  place: z.string().trim().min(2).max(100).default('Taj Mahal'),
});

const pushTestSchema = z
  .object({
    userId: z.string().trim().min(1).max(64).optional(),
    deviceId: z.string().trim().min(1).max(64).optional(),
    token: z
      .string()
      .trim()
      .min(20, 'That does not look like a push token.')
      .max(4096, 'That does not look like a push token.')
      .regex(/^[\w:.-]+$/, 'That does not look like a push token.')
      .optional(),
    title: z.string().trim().min(1, 'Write a title.').max(60, 'The title can be 60 letters at most.'),
    body: z.string().trim().min(1, 'Write a message.').max(200, 'The message can be 200 letters at most.'),
    /** Show the "I'm fine" and "Reply" buttons on the phone. */
    buttons: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.userId) !== Boolean(v.token), { message: 'Choose a person or paste a token, not both.' });

/** True: real money. False: Dodo test mode. */
const paymentSettingSchema = z.object({ live: z.boolean() });

export function adminRoutes(db: Db, payments: Payments): Router {
  const r = Router();
  r.use('/admin', requireAuth(db), requireAdmin(db));

  r.get('/admin/users', async (_req, res) => {
    res.json({ users: await db.listUsersForAdmin() });
  });

  /**
   * Who received what. Only the journey id and coarse place come from the stored
   * data; SOS coordinates and photo links are never sent.
   */
  r.get('/admin/notifications', async (req, res) => {
    const { limit } = parse(limitSchema, req.query);
    const [users, rows, journeys] = await Promise.all([
      db.listUsersForAdmin(),
      db.listNotificationsForAdmin(limit),
      db.listJourneysForAdmin(JOURNEY_LIMIT),
    ]);
    const who = new Map(users.map((u) => [u.id, u]));
    const trips = new Map(journeys.map((j) => [j.id, j]));
    res.json({
      notifications: rows.map((n) => {
        const recipient = who.get(n.userId);
        const j = n.journeyId ? trips.get(n.journeyId) : undefined;
        const traveller = j ? who.get(j.ownerId) : undefined;
        return {
          id: n.id,
          type: n.type,
          title: n.title,
          body: n.body,
          read: n.read,
          createdAt: n.createdAt,
          recipient: { id: n.userId, name: recipient?.displayName ?? '', email: recipient?.email ?? null },
          journeyId: n.journeyId,
          traveller: j ? { id: j.ownerId, name: traveller?.displayName ?? '' } : null,
          place: placeOf(n, j),
          // Only that a ride photo came with it. The photo itself never leaves the server.
          hasAttachment: n.type === 'attachment',
        };
      }),
    });
  });

  /**
   * Every payment Dodo knows of, newest first (up to 500): the money side of the admin screens. Read from Dodo, which
   * is the record of what was charged. Only what the Revenue screen shows: no card details, invoice links or ids.
   */
  r.get('/admin/payments', async (_req, res) => {
    const billing = await payments.onSale();
    if (!billing) throw new AppError(503, 'billing_unavailable', 'Payments are not set up on this server.');
    res.set('Cache-Control', 'no-store');
    res.json({ mode: billing.mode, ...(await listPayments(billing)) });
  });

  /** What the settings screens show: the mode, who changed it, and whether each mode has its keys. Never a key. */
  async function paymentSettingView(s: SystemSetting) {
    const state = (mode: 'test' | 'live') => ({ ready: payments.modes.missing[mode].length === 0, missing: payments.modes.missing[mode] });
    return {
      live: s.livePayments,
      updatedAt: s.updatedAt,
      updatedBy: s.updatedBy ? { id: s.updatedBy, name: await db.getDisplayName(s.updatedBy) } : null,
      testKeys: state('test'),
      liveKeys: state('live'),
    };
  }

  /** Whether payments are live or test. Read from the database every time. */
  r.get('/admin/settings/payments', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await paymentSettingView(await payments.setting()));
  });

  /**
   * Switches new payments between live and test. Live needs all its keys on the server. Going back to test is always
   * allowed, because it stops real charges. Payments and subscriptions already made stay in the mode they were made in.
   */
  r.put('/admin/settings/payments', async (req, res) => {
    const { live } = parse(paymentSettingSchema, req.body);
    const missing = payments.modes.missing.live;
    if (live && missing.length > 0) {
      throw new AppError(409, 'live_not_ready', `Live payments cannot be turned on yet. Missing on the server: ${missing.join(', ')}.`);
    }
    const admin = userOf(req).id;
    const saved = await payments.save(live, admin);
    logInfo(`[billing] payments set to ${live ? 'LIVE' : 'TEST'} admin=${admin}`);
    res.set('Cache-Control', 'no-store');
    res.json(await paymentSettingView(saved));
  });

  /** Per user: how many journeys, and per journey how many notifications went out and from where. */
  r.get('/admin/journey-activity', async (_req, res) => {
    const [users, journeys, rows] = await Promise.all([
      db.listUsersForAdmin(),
      db.listJourneysForAdmin(JOURNEY_LIMIT),
      db.listNotificationsForAdmin(NOTIFICATION_SCAN),
    ]);
    const byJourney = new Map<string, AdminNotificationRow[]>();
    for (const n of rows) {
      if (!n.journeyId) continue;
      byJourney.set(n.journeyId, [...(byJourney.get(n.journeyId) ?? []), n]);
    }
    const trips = new Map(journeys.map((j) => [j.id, j]));
    res.json({
      users: users
        .map((u) => {
          const mine = journeys
            .filter((j) => j.ownerId === u.id)
            .map((j) => {
              const sent = byJourney.get(j.id) ?? [];
              return {
                ...adminJourney(j),
                notificationCount: sent.length,
                recipientCount: new Set(sent.map((n) => n.userId)).size,
                places: [...new Set(sent.map((n) => placeOf(n, trips.get(j.id))).filter((p): p is string => !!p))],
              };
            });
          return {
            id: u.id,
            name: u.displayName,
            email: u.email,
            countryCode: u.countryCode,
            journeyCount: u.journeys.total,
            notificationCount: mine.reduce((s, j) => s + j.notificationCount, 0),
            journeys: mine,
          };
        })
        .sort((a, b) => b.journeyCount - a.journeyCount || b.notificationCount - a.notificationCount),
    });
  });

  /** Every discount offer, newest first, with where it stands now. */
  r.get('/admin/coupons', async (_req, res) => {
    const now = new Date();
    res.json({ coupons: (await db.listCoupons()).map((c) => couponView(c, now, payments.modeOf(c))) });
  });

  /**
   * Makes an offer: the discount is created in Dodo first (it is what takes the money off), then remembered here.
   * It lasts between two times, takes a percentage off the first payment, and is shown to signed-in people only while live.
   */
  r.post('/admin/coupons', async (req, res) => {
    const body = parse(couponSchema, req.body);
    const now = new Date();
    const startsAt = new Date(body.startsAt ?? now.toISOString());
    const endsAt = new Date(body.endsAt);
    if (endsAt.getTime() <= now.getTime()) throw badRequest('The end time must be in the future.');
    if (endsAt.getTime() <= startsAt.getTime()) throw badRequest('The end time must be after the start time.');
    if (endsAt.getTime() - startsAt.getTime() > MAX_COUPON_DAYS * DAY_MS) {
      throw badRequest(`An offer can run for ${MAX_COUPON_DAYS} days at most.`);
    }
    const billing = await payments.forNewPayment().catch((e: unknown) => {
      if (payments.all().length > 0) throw e;
      throw new AppError(503, 'billing_unavailable', 'Payments are not set up, so offers cannot be made yet.');
    });
    const used = await db.getCouponByCode(body.code);
    if (used) {
      const where = payments.modeOf(used) === billing.mode ? '' : ` by an offer made in ${payments.modeOf(used)} mode`;
      throw conflict(`That code is already used${where}. Pick another.`);
    }

    const dodoDiscountId = await createDiscount(billing, {
      code: body.code,
      name: body.title,
      percentOff: body.percentOff,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
    });
    try {
      const coupon = await db.createCoupon({
        code: body.code,
        title: body.title,
        percentOff: body.percentOff,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        dodoDiscountId,
        active: true,
        paymentMode: billing.mode,
        createdBy: userOf(req).id,
      });
      res.status(201).json(couponView(coupon, now, billing.mode));
    } catch (e) {
      // Do not leave a working discount in Dodo that this dashboard knows nothing about.
      await deleteDiscount(billing, dodoDiscountId).catch(() => undefined);
      throw e;
    }
  });

  /** Ends an offer now. The discount is removed in Dodo first, so the code stops working there too. */
  r.post('/admin/coupons/:id/end', async (req, res) => {
    const coupon = await db.getCoupon(String(req.params.id));
    if (!coupon) throw notFound('Offer not found');
    if (coupon.active) {
      if (coupon.dodoDiscountId) {
        // Ended where it was made, whichever mode is on now.
        const billing = payments.modes[payments.modeOf(coupon)];
        if (!billing) throw new AppError(503, 'billing_unavailable', 'Payments are not set up, so this offer cannot be ended here.');
        await deleteDiscount(billing, coupon.dodoDiscountId);
      }
      const ended = await db.endCoupon(coupon.id);
      if (!ended) throw notFound('Offer not found');
      res.json(couponView(ended, new Date(), payments.modeOf(ended)));
      return;
    }
    res.json(couponView(coupon, new Date(), payments.modeOf(coupon)));
  });

  /** The phones a person has registered for push: which kind and when last seen. Never the token. */
  r.get('/admin/users/:id/devices', async (req, res) => {
    const id = String(req.params.id);
    const users = await db.listUsersForAdmin();
    if (!users.some((u) => u.id === id)) throw notFound('User not found');
    const devices = await db.listDevicesForAdmin(id);
    res.json({
      pushEnabled: getPushSender() !== null,
      devices: devices.map((d) => ({ id: d.id, platform: d.platform, updatedAt: d.updatedAt })),
    });
  });

  /** Sends a test notification to a person's phone. Only a push: nothing is saved in their notification list. */
  r.post('/admin/push-test', async (req, res) => {
    const body = parse(pushTestSchema, req.body);
    const sender = getPushSender();
    if (!sender) throw new AppError(503, 'push_unavailable', 'Push notifications are not set up on this server yet.');

    const started = Date.now();
    let tokens: string[];
    if (body.token) {
      tokens = [body.token];
      logInfo(`[push-test] mode=token buttons=${body.buttons === true} token=${tokenTag(body.token)}`);
    } else {
      const userId = body.userId ?? '';
      const users = await db.listUsersForAdmin();
      if (!users.some((u) => u.id === userId)) throw notFound('User not found');
      const devices = await db.listDevicesForAdmin(userId);
      const chosen = body.deviceId ? devices.filter((d) => d.id === body.deviceId) : devices;
      if (chosen.length === 0) {
        throw new AppError(
          409,
          'no_devices',
          body.deviceId
            ? 'That phone is no longer registered. Pick the person again.'
            : 'This person has no phone registered yet. They need to open the app once and allow notifications.',
        );
      }
      tokens = chosen.map((d) => d.pushToken);
      logInfo(
        `[push-test] mode=person buttons=${body.buttons === true} user=${userId} registered=${devices.length} picked=${body.deviceId ?? 'all'} ` +
          chosen.map((d) => `${d.platform}:${tokenTag(d.pushToken)}:seen=${d.updatedAt}`).join(' '),
      );
    }

    let dead: string[];
    try {
      dead = await sender.send(
        tokens,
        body.buttons
          ? { title: body.title, body: body.body, data: { type: 'admin_test', actions: 'quick_reply' }, dataOnly: true }
          : { title: body.title, body: body.body, data: { type: 'admin_test' } },
      );
    } catch (e) {
      logError(`[push] admin test failed reason=${errorText(e)}`);
      throw new AppError(503, 'push_failed', 'Firebase could not send the notification. Check the Firebase setup on the server.');
    }
    // A phone Firebase no longer knows is dropped, the same as for every other push.
    await Promise.all(dead.map((t) => db.deletePushToken(t)));
    logInfo(`[push-test] done attempted=${tokens.length} dead=${dead.length} ms=${Date.now() - started}`);
    res.json({ attempted: tokens.length, rejected: dead.length });
  });

  /**
   * Sends a meal question (FR-NOT-17) to a person who has a journey running, now, whatever the time.
   * It uses the real flow, so answering tells that journey's contacts. Asking the same meal twice
   * on one local day re-sends the same question.
   */
  r.post('/admin/meal-test', async (req, res) => {
    const body = parse(mealTestSchema, req.body);
    const open = (await db.listJourneysForAdmin(500)).find((j) => j.ownerId === body.userId && (j.status === 'active' || j.status === 'overdue'));
    if (!open) throw new AppError(409, 'no_journey', 'This person has no journey running. Start one in the app first (any length).');
    const { day, minutes } = localClock(Date.now(), open.tzOffsetMinutes);
    const meal =
      body.meal ??
      (['breakfast', 'lunch', 'dinner'] as const).find((m) => minutes >= MEAL_WINDOWS[m].from && minutes < MEAL_WINDOWS[m].to) ??
      (minutes < 12 * 60 ? 'breakfast' : minutes < 18 * 60 ? 'lunch' : 'dinner');
    const asked = new Date().toISOString();
    const checkin =
      (await db.claimMealCheckin({ journeyId: open.id, ownerId: body.userId, meal, localDay: day, askedAt: asked })) ??
      (await db.findMealCheckin(open.id, meal, day));
    if (!checkin) throw new AppError(500, 'meal_failed', 'Could not create the meal question.');
    let phones: number;
    try {
      phones = await deliverMealQuestion(db, open.id, body.userId, checkin);
    } catch (e) {
      logError(`[meal-test] push failed reason=${errorText(e)}`);
      throw new AppError(503, 'push_failed', 'Firebase could not send the notification. Check the Firebase setup on the server.');
    }
    logInfo(`[meal-test] user=${body.userId} meal=${meal} phones=${phones}`);
    res.json({ meal, phones, journeyId: open.id, contacts: open.contactIds.length });
  });

  /**
   * Sends a "passing near a famous place" notification (FR-NOT-18) for a Wikipedia article the admin names, to the
   * person's own phones. It does not need a journey or the person's location, and does not count against the 8 a journey may get.
   */
  r.post('/admin/place-test', async (req, res) => {
    const body = parse(placeTestSchema, req.body);
    const users = await db.listUsersForAdmin();
    if (!users.some((u) => u.id === body.userId)) throw notFound('User not found');
    const wiki = getLandmarkSource();
    if (!wiki.enabled) throw new AppError(503, 'info_unavailable', 'Place information is not available on this server.');
    let found;
    try {
      found = await wiki.place(body.place);
    } catch (e) {
      logError(`[place-test] lookup failed reason=${errorText(e)}`);
      throw new AppError(503, 'info_unavailable', 'Wikipedia could not be reached. Try again in a moment.');
    }
    if (!found) throw notFound('No Wikipedia article was found for that name.');
    const p = found.value;
    const phones = await deliverPlaceAlert(db, body.userId, null, {
      title: p.title,
      description: p.description,
      summary: clip(p.extract, 260),
      image: p.image,
      url: p.url,
      fame: 0,
      lat: 0,
      lng: 0,
    });
    logInfo(`[place-test] user=${body.userId} phones=${phones}`);
    res.json({ title: p.title, phones, hasImage: Boolean(p.image) });
  });

  r.get('/admin/users/:id/journeys', async (req, res) => {
    const id = String(req.params.id);
    const users = await db.listUsersForAdmin();
    if (!users.some((u) => u.id === id)) throw notFound('User not found');
    const journeys = await db.listJourneys(id, { limit: 100 });
    res.json({ journeys: journeys.map(adminJourney) });
  });

  /**
   * Marks a running journey as completed for the traveller, for example when they forgot to. Nobody saw them arrive, so
   * `arrivedAt` stays empty and their contacts are told that Arrivo closed it, never that they "arrived safely".
   * Safe to repeat. Sharing stops: the phone's next location is refused, which ends the journey in the app.
   */
  r.post('/admin/users/:id/journeys/:journeyId/complete', async (req, res) => {
    const ownerId = String(req.params.id);
    const id = String(req.params.journeyId);
    const updated = await db.updateJourney(ownerId, id, { status: 'completed', endedAt: new Date().toISOString() }, ['active', 'overdue']);
    if (!updated) {
      const j = await db.getJourney(ownerId, id);
      if (!j) throw notFound('Journey not found');
      if (j.status !== 'completed') throw conflict(`This journey was already ${j.status}`);
      return void res.json(adminJourney(j));
    }
    logInfo(`[admin] journey completed admin=${userOf(req).id} owner=${ownerId} journey=${id}`);
    const who = (await db.getDisplayName(ownerId)) || 'Someone';
    await Promise.all([
      notifyFollowers(db, ownerId, updated.contactIds, {
        type: 'journey_cancelled',
        title: `${who}'s journey was closed by Arrivo`,
        body: `The trip to ${updated.destinationName} is marked as completed. ${who} did not confirm arriving, so check with them.`,
        data: { journeyId: id },
      }),
      notifyUser(db, ownerId, {
        type: 'journey_cancelled',
        title: 'Your journey was closed by Arrivo',
        body: `The trip to ${updated.destinationName} is marked as completed. Your location is no longer shared.`,
        data: { journeyId: id },
      }),
    ]);
    res.json(adminJourney(updated));
  });

  return r;
}
