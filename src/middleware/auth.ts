import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { Db } from '../db/types.js';
import { announceNewUser } from '../lib/adminAlerts.js';
import { AppError, unauthorized } from '../lib/errors.js';
import type { AuthUser } from '../types.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
    /** Set per app from REQUIRE_2FA. */
    twoStepRequired?: boolean;
    /** The sign-in session of the token (see tokenSession). */
    sessionKey?: string;
  }
}

/**
 * Who a token belongs to and which sign-in it is, read from a Supabase access token (a JWT). Only call this on a token
 * the database layer has already verified; it does not check the signature itself. Null for a token that is not a
 * JWT (the dev tokens of memory mode), which two-step sign-in never applies to.
 */
export function tokenSession(token: string): { sub: string; key: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: unknown; session_id?: unknown };
    if (typeof payload.sub !== 'string') return null;
    // One sign-in on one phone is one session; a refreshed token keeps its session id.
    return { sub: payload.sub, key: typeof payload.session_id === 'string' ? payload.session_id : `user:${payload.sub}` };
  } catch {
    return null;
  }
}

/** The session the request came from (set by requireAuth), or null for a token that has none. */
export function sessionKey(req: Request): string | null {
  return req.sessionKey ?? null;
}

export interface AuthOptions {
  /** Let a person through who has not entered the SMS code yet. Only the two-step routes themselves use this. */
  allowUnconfirmed?: boolean;
}

/** Verifies the Bearer token and makes sure the user has a profile row. */
export function requireAuth(db: Db, options: AuthOptions = {}): RequestHandler {
  const known = new Set<string>();
  // Sessions seen confirmed, so most requests do not need a database read. Only "yes" is kept.
  const confirmed = new Map<string, number>();
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) throw unauthorized();
    const token = header.slice(7).trim();
    if (!token) throw unauthorized();

    const user = await db.authenticate(token);
    if (!user) throw unauthorized(db.rejectHint?.(token) ?? 'Invalid or expired token');

    if (!known.has(user.id)) {
      const { profile, created } = await db.registerProfile(user);
      known.add(user.id);
      // Their very first sign-in: tell the admins. Awaited, because a serverless host may stop work that outlives
      // the response; it costs one extra step once per person, and it never fails the request.
      if (created) await announceNewUser(db, profile);
      if (known.size > 5000) known.clear();
    }
    const session = tokenSession(token);
    if (session && session.sub === user.id) req.sessionKey = session.key;
    // Two-step sign-in is on and this sign-in has not entered its SMS code: only the two-step routes may answer.
    if (req.twoStepRequired && !options.allowUnconfirmed && req.sessionKey) {
      const memo = `${user.id}:${req.sessionKey}`;
      const hit = confirmed.get(memo);
      if (!hit || hit < Date.now()) {
        if (!(await db.isTwoStepConfirmed(user.id, req.sessionKey))) {
          throw new AppError(403, 'two_step_required', 'Please confirm the code we text to your phone.');
        }
        confirmed.set(memo, Date.now() + 5 * 60_000);
        if (confirmed.size > 5000) confirmed.clear();
      }
    }
    req.user = user;
    next();
  };
}

export function userOf(req: Request): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
