import { AppError } from './errors.js';

/** What a code check says. `wrong` covers a wrong, expired or already used code. */
export type CheckResult = 'approved' | 'wrong';

/**
 * Texts a one-time code to a phone and checks it (two-step sign-in, FR-ACC-11). The numbers are E.164
 * (`+919876543210`). Implementations never log a number or a code.
 */
export interface SmsVerifier {
  start(phone: string): Promise<void>;
  check(phone: string, code: string): Promise<CheckResult>;
}

/** Used when no provider is set up: the app is told two-step sign-in is not open, not that something broke. */
export const noSmsVerifier: SmsVerifier = {
  async start() {
    throw new AppError(503, 'sms_unavailable', 'Two-step sign-in is not set up yet. Please try again later.');
  },
  async check() {
    throw new AppError(503, 'sms_unavailable', 'Two-step sign-in is not set up yet. Please try again later.');
  },
};

export interface TwilioVerifyConfig {
  accountSid: string;
  authToken: string;
  serviceSid: string;
}

// Twilio Verify error codes we turn into plain messages.
const TOO_MANY = new Set([20429, 60203, 60202, 60212]);
const BAD_NUMBER = new Set([60200, 60205, 21211, 21614]);

/** Twilio Verify (https://www.twilio.com/docs/verify/api): Twilio makes, sends, expires and limits the codes. */
export function twilioVerify(cfg: TwilioVerifyConfig, fetchImpl: typeof fetch = fetch): SmsVerifier {
  const base = `https://verify.twilio.com/v2/Services/${encodeURIComponent(cfg.serviceSid)}`;
  const auth = `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64')}`;

  async function post(path: string, form: Record<string, string>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/${path}`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AppError(503, 'sms_unavailable', 'We could not reach the text message service. Please try again.');
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      /* no body */
    }
    return { ok: res.ok, status: res.status, body };
  }

  function fail(status: number, body: Record<string, unknown>): never {
    const code = typeof body.code === 'number' ? body.code : 0;
    if (status === 429 || TOO_MANY.has(code)) {
      throw new AppError(429, 'too_many_tries', 'Too many tries. Please wait a few minutes and try again.');
    }
    if (BAD_NUMBER.has(code)) {
      throw new AppError(400, 'bad_phone', 'We could not text that number. Check it and try again.');
    }
    // Twilio's own message can hold the number, so it is not passed on or logged.
    throw new AppError(503, 'sms_unavailable', 'We could not send the code. Please try again in a minute.');
  }

  return {
    async start(phone) {
      const r = await post('Verifications', { To: phone, Channel: 'sms' });
      if (!r.ok) fail(r.status, r.body);
    },
    async check(phone, code) {
      const r = await post('VerificationCheck', { To: phone, Code: code });
      // Twilio answers 404 when there is no pending code (expired, or already approved).
      if (r.status === 404) return 'wrong';
      if (!r.ok) fail(r.status, r.body);
      return r.body.status === 'approved' ? 'approved' : 'wrong';
    },
  };
}

/**
 * Numbers that never get a real text and always use a fixed code, for testing without sending SMS.
 * Input like `919304266642=123456,14155550100=654321` (digits, country code first, no plus).
 */
export function parseTestNumbers(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? '').split(',')) {
    const [n, c] = part.split('=').map((s) => s?.trim() ?? '');
    const digits = n?.replace(/\D/g, '');
    if (digits && c && /^\d{4,8}$/.test(c)) out.set(digits, c);
  }
  return out;
}

/** Lets the listed test numbers skip [real] and use their fixed code. Everything else goes to [real]. */
export function withTestNumbers(real: SmsVerifier, tests: Map<string, string>): SmsVerifier {
  if (tests.size === 0) return real;
  const digits = (p: string) => p.replace(/\D/g, '');
  return {
    async start(phone) {
      if (tests.has(digits(phone))) return;
      return real.start(phone);
    },
    async check(phone, code) {
      const fixed = tests.get(digits(phone));
      if (fixed !== undefined) return fixed === code ? 'approved' : 'wrong';
      return real.check(phone, code);
    },
  };
}
