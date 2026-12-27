import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/types.js';
import { concern, minute, type Companion } from '../domain/companion.js';
import { isOpen } from '../domain/journeyRules.js';
import { subscriptionPlanDetails } from '../domain/plans.js';
import { conflict, forbidden, notFound } from '../lib/errors.js';
import { notifyFollowers, notifyUser } from '../lib/notify.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';
import type { Journey } from '../types.js';

const reasons = {
  route: 'You appear to be away from the planned route.',
  stop: 'Your location has stayed in one area for a while.',
  night: 'Time for your night travel check-in.',
  family: 'A family member requested a check-in.',
};
async function ask(db: Db, id: string, owner: string, s: Companion, pending: keyof typeof reasons, now: number) {
  if (!(await db.saveCompanion(id, { ...s, pending, asked: now, alerted: false }))) return false;
  await notifyUser(db, owner, {
    type: 'journey_progress',
    title: 'Everything okay?',
    body:
      reasons[pending] +
      (pending === 'family'
        ? ' Open Arrivo to respond.'
        : ' Check in within 10 minutes or your journey contacts will be notified.'),
    data: { journeyId: id },
  });
  return true;
}

export async function checkJourney(db: Db, j: Journey & { ownerId: string }, now: number) {
  if (j.sharingPaused || !isOpen(j.status)) return;
  const s = await db.companion(j.id);
  if (s.pending === 'family') {
    if (now - (s.asked ?? now) >= 10 * minute) await db.saveCompanion(j.id, { ...s, pending: null });
    return;
  }
  if (!s.enabled) return;
  if (s.pending) {
    if (s.alerted || now - (s.asked ?? now) < 10 * minute) return;
    const current = await db.getJourney(j.ownerId, j.id);
    if (!current || !isOpen(current.status) || current.sharingPaused || !current.contactIds.length) return;
    if (!(await db.saveCompanion(j.id, { ...s, alerted: true }))) return;
    const name = (await db.getDisplayName(j.ownerId).catch(() => '')) || 'Your traveller';
    await notifyFollowers(db, j.ownerId, current.contactIds, {
      type: 'journey_progress',
      title: name + ' missed a check-in',
      body: 'Arrivo has not received a response. Try calling them. Their phone may be offline.',
      data: { journeyId: j.id },
    });
    return;
  }
  const fixes = await db.recentFixes(j.id, new Date(now - 21 * minute).toISOString());
  const reason = concern(j, s, fixes, now);
  if (reason) await ask(db, j.id, j.ownerId, s, reason, now);
}

async function shared(db: Db, user: string) {
  const plan = await subscriptionPlanDetails(db, user);
  const owner = plan.via?.ownerId ?? (plan.plan === 'family' ? user : null);
  if (!owner) throw forbidden('An active Family Pack is required.');
  const ids = [
    owner,
    ...(await db.listFamilyMembers(owner)).filter((m) => m.status === 'accepted').map((m) => m.memberUserId),
  ];
  const items = [];
  for (const f of await db.listFollowing(user)) {
    const match = await db.getJourneyForWatch(f.journeyId);
    if (!match || !ids.includes(match.ownerId) || !isOpen(match.journey.status) || match.journey.sharingPaused) continue;
    const s = await db.companion(f.journeyId);
    items.push({
      owner: match.ownerId,
      state: s,
      view: {
        journeyId: f.journeyId,
        name: f.travellerName,
        avatar: f.travellerAvatarUrl,
        eta: f.expectedArrival,
        position: f.lastLocation,
        battery: s.batteryAt && Date.now() - s.batteryAt < 10 * minute ? s.battery : null,
      },
    });
  }
  return items;
}

const change = z.object({
  refreshBattery: z.boolean().optional(),
  enabled: z.boolean().optional(),
  night: z.boolean().optional(),
  battery: z.number().int().min(0).max(100).nullable().optional(),
  reply: z.enum(['safe', 'detour']).optional(),
});
export function companionRoutes(db: Db) {
  const r = Router();
  r.use('/companion', requireAuth(db));
  r.get('/companion/family', async (req, res) => {
    res.set('Cache-Control', 'private, no-store').json({ items: (await shared(db, userOf(req).id)).map((x) => x.view) });
  });
  r.post('/companion/:id/request', async (req, res) => {
    const found = (await shared(db, userOf(req).id)).find((x) => x.view.journeyId === req.params.id);
    if (!found) throw notFound('No shared journey.');
    const now = Date.now();
    if (
      found.state.pending ||
      now - (found.state.requested ?? 0) < 15 * minute ||
      !(await ask(db, found.view.journeyId, found.owner, { ...found.state, requested: now }, 'family', now))
    )
      throw conflict('A check-in was already requested.');
    res.status(204).end();
  });
  r.post('/companion/:id', async (req, res) => {
    const uid = userOf(req).id;
    const j = await db.getJourney(uid, String(req.params.id));
    if (!j || !isOpen(j.status)) throw notFound('No active journey.');
    const input = parse(change, req.body);
    const now = Date.now();
    const state = await db.companion(j.id);
    if (input.reply && !state.pending && now - (state.replied ?? 0) < minute) throw conflict('You just checked in.');
    const next = { ...state };
    if (input.enabled !== undefined) {
      next.enabled = input.enabled;
      next.night = input.enabled && !!input.night;
      next.since = now;
      if (!input.enabled && state.pending !== 'family') next.pending = null;
    }
    if (input.battery !== undefined && (!input.refreshBattery || state.battery != null)) {
      next.battery = j.sharingPaused ? null : input.battery;
      next.batteryAt = now;
    }
    if (input.reply) {
      if (j.sharingPaused) throw conflict('Resume sharing to send a check-in.');
      next.pending = null;
      next.replied = now;
      next.since = now;
      next.alerted = false;
      if (input.reply === 'detour') next.detour = true;
    }
    if (Object.keys(input).length && !(await db.saveCompanion(j.id, next)))
      throw conflict('Your check-in changed. Try again.');
    if (input.reply && j.contactIds.length) {
      const name = (await db.getDisplayName(uid).catch(() => '')) || 'Your traveller';
      await notifyFollowers(db, uid, j.contactIds, {
        type: 'journey_progress',
        title: name + ' checked in',
        body: input.reply === 'detour' ? 'They are taking a different route.' : 'They confirmed they are safe.',
        data: { journeyId: j.id },
      });
    }
    res.json({
      batteryShared: next.battery != null,
      enabled: !!next.enabled,
      night: !!next.night,
      prompt: next.pending ? reasons[next.pending] : null,
      alerted: !!next.alerted,
    });
  });
  return r;
}
