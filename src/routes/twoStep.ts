import { Router } from 'express';
import { z } from 'zod';

import type { Db } from '../db/types.js';
import { AppError, badRequest } from '../lib/errors.js';
import type { SmsVerifier } from '../lib/smsVerify.js';
import { requireAuth, sessionKey, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';

/** `+919876543210`: a plus, then 8 to 15 digits that do not start with 0. */
const e164 = z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Enter the number with its country code, like +91 98765 43210.');

const sendSchema = z.object({ phone: e164.optional() });
const verifySchema = z.object({ code: z.string().trim().regex(/^\d{4,8}$/, 'Enter the code from the text message.'), phone: e164.optional() });

/** Hides all but the last 3 digits. The saved number itself is never sent to the phone app. */
export function maskPhone(phone: string): string {
  return `•••••••${phone.replace(/\D/g, '').slice(-3)}`;
}

const SENDS_PER_WINDOW = 5;
const WINDOW_MS = 10 * 60_000;

/**
 * Two-step sign-in (FR-ACC-11): a code texted to the person's phone after Google sign-in. These routes are open to a
 * signed-in person who has not passed the code yet; every other route refuses them when `REQUIRE_2FA` is on.
 * The person's number is saved the first time it is confirmed and cannot be changed here.
 */
export function twoStepRoutes(db: Db, sms: SmsVerifier): Router {
  const r = Router();
  r.use('/two-step', requireAuth(db, { allowUnconfirmed: true }));

  // Per person, on top of Twilio's own limits, so one account cannot run up the SMS bill.
  const sends = new Map<string, number[]>();
  function allowSend(userId: string): boolean {
    const now = Date.now();
    const recent = (sends.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= SENDS_PER_WINDOW) {
      sends.set(userId, recent);
      return false;
    }
    recent.push(now);
    sends.set(userId, recent);
    if (sends.size > 5000) sends.clear();
    return true;
  }

  /** The saved number, else the one typed this time. */
  async function numberFor(userId: string, typed: string | undefined): Promise<{ phone: string; saved: boolean }> {
    const saved = await db.getTwoStepPhone(userId);
    if (saved) return { phone: saved, saved: true };
    if (!typed) throw badRequest('Enter your phone number first.');
    return { phone: typed, saved: false };
  }

  r.get('/two-step/status', async (req, res) => {
    const user = userOf(req);
    const phone = await db.getTwoStepPhone(user.id);
    const key = sessionKey(req);
    const confirmed = key ? await db.isTwoStepConfirmed(user.id, key) : false;
    res.json({ confirmed, phone: phone ? maskPhone(phone) : null });
  });

  r.post('/two-step/send', async (req, res) => {
    const user = userOf(req);
    const body = parse(sendSchema, req.body ?? {});
    const { phone } = await numberFor(user.id, body.phone);
    if (!allowSend(user.id)) {
      throw new AppError(429, 'too_many_tries', 'Too many tries. Please wait a few minutes and try again.');
    }
    await sms.start(phone);
    res.json({ sent: true, phone: maskPhone(phone) });
  });

  r.post('/two-step/verify', async (req, res) => {
    const user = userOf(req);
    const key = sessionKey(req);
    if (!key) throw badRequest('Sign in again, then try the code.');
    const body = parse(verifySchema, req.body ?? {});
    const { phone, saved } = await numberFor(user.id, body.phone);
    if ((await sms.check(phone, body.code)) !== 'approved') {
      throw new AppError(400, 'wrong_code', 'That code is not right or has expired.');
    }
    if (!saved) await db.saveTwoStepPhone(user.id, phone);
    await db.confirmTwoStep(user.id, key);
    res.json({ confirmed: true, phone: maskPhone(phone) });
  });

  return r;
}
