import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

import { isOpen } from '../domain/journeyRules.js';
import type { Db } from '../db/types.js';
import { badRequest, conflict, gone, notFound } from '../lib/errors.js';
import type { PlacesProvider } from '../lib/places.js';
import { decodePolyline } from '../lib/polyline.js';
import { maybeAlertLandmark } from '../lib/landmarks.js';
import { maybeSendProgress } from '../lib/progress.js';
import { parse } from '../middleware/errors.js';
import { pointsSchema } from './journeys.js';

/**
 * Location upload for the background service on the phone. The service runs
 * without the app's sign-in session, so it uses the journey's private track
 * token instead. The token only lets it add location points to that one journey,
 * and stops working the moment the journey ends.
 */
export function trackRoutes(db: Db, places: PlacesProvider): Router {
  const r = Router();
  r.use('/track', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));

  async function open(token: string) {
    if (token.length < 20 || token.length > 80) throw notFound('Unknown journey');
    const found = await db.getJourneyByTrackToken(token);
    if (!found) throw notFound('Unknown journey');
    if (!isOpen(found.journey.status)) throw gone('This journey has ended');
    return found;
  }

  /** Where things stand: lets the service notice a journey ended or the arrival time moved. */
  r.get('/track/:token', async (req, res) => {
    const { journey: j } = await open(String(req.params.token));
    res.json({ status: j.status, expectedArrival: j.expectedArrival });
  });

  r.post('/track/:token/location', async (req, res) => {
    const { journey: j, ownerId } = await open(String(req.params.token));
    const { points } = parse(pointsSchema, req.body);
    const limit = Date.now() + 5 * 60_000;
    const sane = points.filter((p) => new Date(p.recordedAt).getTime() <= limit);
    if (sane.length === 0) throw badRequest('Location timestamps are in the future');
    await db.addLocationPoints(j.id, sane);
    await maybeSendProgress(db, places, j, ownerId, sane);
    await maybeAlertLandmark(db, j, ownerId, sane);
    res.status(202).json({ accepted: sane.length, status: j.status, expectedArrival: j.expectedArrival });
  });

  /**
   * The traveller took another way: contacts see this route from now on. It starts where the
   * traveller is, so it is refused while sharing is paused. The planned route is kept for the
   * detour check.
   */
  r.post('/track/:token/route', async (req, res) => {
    const { journey: j } = await open(String(req.params.token));
    const { polyline } = parse(z.object({ polyline: z.string().min(1).max(40_000) }), req.body);
    const points = decodePolyline(polyline);
    if (points.length < 2 || !points.every((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180)) {
      throw badRequest('That route is not valid');
    }
    if (!(await db.setLiveRoute(j.id, polyline))) throw conflict('Sharing is paused');
    res.json({ saved: true });
  });

  /** "Pause sharing" on the phone: the scheduled check then expects silence. */
  r.post('/track/:token/sharing', async (req, res) => {
    const { journey: j } = await open(String(req.params.token));
    const { paused } = parse(z.object({ paused: z.boolean() }), req.body);
    await db.setSharingPaused(j.id, paused);
    if (paused) {
      const state = await db.companion(j.id);
      await db.saveCompanion(j.id,{...state,pending:null,since:Date.now(),battery:null});
    }
    res.json({ paused });
  });

  return r;
}
