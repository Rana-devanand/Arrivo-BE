import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import type { Db } from '../db/types.js';
import { normalizeInviteCode } from '../lib/inviteCode.js';
import { errorText, logError, logInfo } from '../lib/log.js';
import { getWhatsAppSender, sameSecret, verifyWhatsAppSignature } from '../lib/whatsapp.js';
import type { WithRawBody } from './billing.js';

interface InboundMessage {
  from?: string;
  type?: string;
  text?: { body?: string };
}

interface WebhookBody {
  entry?: { changes?: { value?: { messages?: InboundMessage[] } }[] }[];
}

const JOIN = /^JOIN[\s:-]*([A-Z0-9 -]{8,12})$/;
const STOP_WORDS = new Set(['STOP', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL']);

/**
 * Meta's WhatsApp webhook (FR-NOT-16). Public, so every request is checked:
 * the verify token when Meta sets the webhook up, and the signature on every message after that.
 *
 *   "JOIN ABCD2345"  a contact agrees to journey updates (opt-in; the code is their invite code)
 *   "STOP"           the contact switches every update off
 */
export function whatsappRoutes(db: Db, secrets: { verifyToken?: string; appSecret?: string }): Router {
  const r = Router();
  if (!secrets.verifyToken || !secrets.appSecret) return r;
  const { verifyToken, appSecret } = secrets;
  r.use('/whatsapp', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false }));

  // Meta calls this once when the webhook is saved in the dashboard.
  r.get('/whatsapp/webhook', (req, res) => {
    const mode = String(req.query['hub.mode'] ?? '');
    const token = String(req.query['hub.verify_token'] ?? '');
    const challenge = String(req.query['hub.challenge'] ?? '');
    if (mode === 'subscribe' && sameSecret(token, verifyToken)) return void res.status(200).type('text/plain').send(challenge);
    res.status(403).end();
  });

  r.post('/whatsapp/webhook', async (req, res) => {
    const raw = (req as WithRawBody).rawBody;
    if (!raw || !verifyWhatsAppSignature(raw, req.get('x-hub-signature-256'), appSecret)) {
      logError('[whatsapp] webhook refused: bad or missing signature');
      return void res.status(401).end();
    }
    // Answer first: Meta repeats any message that is not acknowledged quickly.
    res.status(200).end();
    const body = req.body as WebhookBody;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const m of change.value?.messages ?? []) {
          try {
            await handleMessage(db, m);
          } catch (e) {
            logError(`[whatsapp] could not handle a message: ${errorText(e)}`);
          }
        }
      }
    }
  });

  return r;
}

async function handleMessage(db: Db, m: InboundMessage): Promise<void> {
  const sender = getWhatsAppSender();
  const from = m.from?.replace(/\D/g, '');
  if (!sender || !from || m.type !== 'text') return;
  const text = (m.text?.body ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  const now = new Date().toISOString();

  if (STOP_WORDS.has(text)) {
    const n = await db.optOutWhatsApp(from, now);
    logInfo(`[whatsapp] stop contacts=${n}`);
    await sender.sendText(from, 'Done. You will not get Arrivo journey updates on WhatsApp any more.');
    return;
  }

  const join = JOIN.exec(text);
  if (!join) return;
  const info = await db.optInWhatsApp(normalizeInviteCode(join[1] ?? ''), from, now);
  if (!info) {
    await sender.sendText(from, 'We could not find that code. Please ask the person who invited you to send the link again.');
    return;
  }
  const owner = (await db.getDisplayName(info.ownerId)) || 'Your contact';
  logInfo('[whatsapp] opt-in');
  await sender.sendText(
    from,
    `You are set. You will get a WhatsApp message when ${owner} starts a journey, is running late, or arrives. Reply STOP at any time to stop.`,
  );
}
