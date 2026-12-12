import { Router } from 'express';
import { z } from 'zod';

import type { Db } from '../db/types.js';
import { logInfo } from '../lib/log.js';
import { requireAuth, userOf } from '../middleware/auth.js';
import { parse } from '../middleware/errors.js';

const replySchema = z
  .object({
    clientId: z.string().trim().min(8).max(64),
    kind: z.enum(['im_fine', 'reply']),
    text: z.string().trim().max(500).optional(),
    title: z.string().trim().max(100).optional(),
    /** When the person tapped, by the phone's clock. Anything else is replaced by the server's time. */
    answeredAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine((v) => v.kind !== 'reply' || Boolean(v.text), { message: 'A reply needs some text.', path: ['text'] });

/** Answers to notifications that have buttons ("I'm fine", "Reply"). Only ever the caller's own. */
export function replyRoutes(db: Db): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.post('/push-replies', async (req, res) => {
    const body = parse(replySchema, req.body);
    const now = Date.now();
    const at = body.answeredAt ? Date.parse(body.answeredAt) : NaN;
    // A phone with a wrong clock must not put answers in the future or years back.
    const answeredAt = Number.isFinite(at) && at <= now + 5 * 60_000 && at >= now - 30 * 24 * 3_600_000 ? new Date(at) : new Date(now);
    await db.savePushReply(userOf(req).id, {
      clientId: body.clientId,
      kind: body.kind,
      replyText: body.kind === 'reply' ? (body.text ?? null) : null,
      title: body.title || null,
      answeredAt: answeredAt.toISOString(),
    });
    logInfo(`[push-reply] saved user=${userOf(req).id} kind=${body.kind} textLength=${body.text?.length ?? 0}`);
    res.status(204).end();
  });

  return r;
}
