import { createHmac, timingSafeEqual } from 'node:crypto';

import { errorText, logError } from './log.js';

/** What happened to one message. A failure carries WhatsApp's error code, never the number or the text. */
export type WhatsAppResult = { ok: true } | { ok: false; code: string };

/**
 * Sends WhatsApp messages through the WhatsApp Business Platform (Cloud API).
 *
 * WhatsApp only lets a business start a conversation with an approved template, and only
 * to a person who agreed to hear from it. Free text is allowed in the 24 hours after the
 * person last wrote to us. Other chat apps can follow the same shape later.
 */
export interface WhatsAppSender {
  /** The business number, digits only with country code. Used to build wa.me links. */
  readonly businessNumber: string;
  /** Name and language of the approved template used for journey updates. */
  readonly updateTemplate: string;
  readonly language: string;
  sendTemplate(to: string, template: string, language: string, params: string[]): Promise<WhatsAppResult>;
  /** Free text. Works only inside the 24 hours after the person wrote to us. */
  sendText(to: string, text: string): Promise<WhatsAppResult>;
}

export interface MetaWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  businessNumber: string;
  apiVersion: string;
  updateTemplate: string;
  language: string;
}

/** Template variables cannot hold line breaks, tabs or long runs of spaces (a WhatsApp rule). */
export function cleanParam(text: string, max = 300): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Digits only: "+91 98765-43210" becomes "919876543210". */
export const digitsOnly = (s: string) => s.replace(/\D/g, '');

export function metaWhatsApp(cfg: MetaWhatsAppConfig, fetchImpl: typeof fetch = fetch): WhatsAppSender {
  const url = `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`;

  async function post(body: Record<string, unknown>): Promise<WhatsAppResult> {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.accessToken}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return { ok: true };
      let code = `http_${res.status}`;
      try {
        const j = (await res.json()) as { error?: { code?: number } };
        if (j.error?.code !== undefined) code = String(j.error.code);
      } catch {
        // Keep the HTTP status as the code.
      }
      return { ok: false, code };
    } catch (e) {
      logError(`[whatsapp] request failed: ${errorText(e)}`);
      return { ok: false, code: 'network' };
    }
  }

  return {
    businessNumber: digitsOnly(cfg.businessNumber),
    updateTemplate: cfg.updateTemplate,
    language: cfg.language,
    sendTemplate: (to, template, language, params) =>
      post({
        to,
        type: 'template',
        template: {
          name: template,
          language: { code: language },
          components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: cleanParam(text) })) }],
        },
      }),
    sendText: (to, text) => post({ to, type: 'text', text: { body: text, preview_url: false } }),
  };
}

let sender: WhatsAppSender | null = null;

/** Called once at start-up (and by tests). Without a sender, WhatsApp is simply off. */
export function setWhatsAppSender(s: WhatsAppSender | null): void {
  sender = s;
}

export function getWhatsAppSender(): WhatsAppSender | null {
  return sender;
}

/** Checks Meta's `X-Hub-Signature-256` header against the exact bytes received. */
export function verifyWhatsAppSignature(raw: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', appSecret).update(raw).digest('hex'), 'utf8');
  const got = Buffer.from(header.slice('sha256='.length), 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Constant-time string compare for the webhook's verify token. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
