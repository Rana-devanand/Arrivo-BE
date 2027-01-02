import type { Express } from 'express';

import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { withLiveCache } from './db/cachedDb.js';
import { MemoryDb } from './db/memoryDb.js';
import { SupabaseDb } from './db/supabaseDb.js';
import type { Db } from './db/types.js';
import { cloudinary, noCloudinary } from './lib/cloudinary.js';
import { noopMailer, resendMailer } from './lib/mailer.js';
import { googlePlaces, noPlaces, type PlacesProvider } from './lib/places.js';
import type { BillingConfig } from './lib/dodo.js';
import { errorText, logError, logInfo } from './lib/log.js';
import type { BillingModes } from './lib/paymentMode.js';
import { fcmSender, setPushSender } from './lib/push.js';
import { upstash } from './lib/redis.js';
import { googleRouting, noRouting } from './lib/routing.js';
import { metaWhatsApp, setWhatsAppSender } from './lib/whatsapp.js';
import { googleNearbyServices, noNearbyServices } from './lib/nearbyServices.js';
import { wikipedia } from './lib/wiki.js';
import type { PaymentMode } from './types.js';
import { noSmsVerifier, parseTestNumbers, twilioVerify, withTestNumbers, type SmsVerifier } from './lib/smsVerify.js';

type DodoName = 'API_KEY' | 'WEBHOOK_SECRET' | 'PRODUCT_PLUS_MONTHLY' | 'PRODUCT_PLUS_6_MONTHS' | 'PRODUCT_PLUS_YEARLY' | 'PRODUCT_FAMILY_YEARLY' | 'PASS_PRODUCTS';

/** The Dodo settings of one mode, and what is missing from them. */
function billingFrom(config: Config, mode: PaymentMode): { cfg: BillingConfig | null; missing: string[] } {
  const prefix = mode === 'live' ? 'DODO_LIVE_' : 'DODO_TEST_';
  // The older names (DODO_API_KEY) always mean test mode. Live keys are only ever read from DODO_LIVE_*.
  const get = (name: DodoName): string | undefined =>
    config[`${prefix}${name}`]?.trim() || (mode === 'test' ? config[`DODO_${name}`]?.trim() : undefined) || undefined;

  const missing: string[] = [];
  const siteUrl = config.SITE_URL;
  const apiKey = get('API_KEY');
  const webhookSecret = get('WEBHOOK_SECRET');
  const [monthly, sixMonths, yearly, familyYearly] = [get('PRODUCT_PLUS_MONTHLY'), get('PRODUCT_PLUS_6_MONTHS'), get('PRODUCT_PLUS_YEARLY'), get('PRODUCT_FAMILY_YEARLY')];
  const passProducts = parsePassProducts(get('PASS_PRODUCTS'), `${prefix}PASS_PRODUCTS`);
  if (!siteUrl) missing.push('SITE_URL');
  if (!apiKey) missing.push(`${prefix}API_KEY`);
  if (!webhookSecret) missing.push(`${prefix}WEBHOOK_SECRET`);
  // Subscriptions are no longer sold, so journey passes alone are enough.
  if (Object.keys(passProducts).length === 0 && !(monthly && sixMonths && yearly)) missing.push(`${prefix}PASS_PRODUCTS`);
  if (!siteUrl || !apiKey || !webhookSecret || missing.length > 0) return { cfg: null, missing };
  return {
    cfg: {
      apiKey,
      webhookSecret,
      mode,
      // Without their ids those plans say "not open yet".
      products: { monthly: monthly ?? '', sixMonths: sixMonths ?? '', yearly: yearly ?? '', ...(familyYearly ? { familyYearly } : {}) },
      passProducts,
      siteUrl: siteUrl.replace(/\/+$/, ''),
    },
    missing,
  };
}

/** The Dodo Payments settings of both modes. Which one is used is a setting in the database (see lib/paymentMode.ts). */
export function billingModesFrom(config: Config): BillingModes {
  const test = billingFrom(config, 'test');
  const live = billingFrom(config, 'live');
  if (test.cfg && live.cfg) {
    // The webhook secret tells a test payment from a real one, so the two must never be the same.
    const same = [
      ...(test.cfg.webhookSecret === live.cfg.webhookSecret ? ['DODO_LIVE_WEBHOOK_SECRET (it is the same as the test one)'] : []),
      ...(test.cfg.apiKey === live.cfg.apiKey ? ['DODO_LIVE_API_KEY (it is the same as the test one)'] : []),
    ];
    if (same.length > 0) {
      live.cfg = null;
      live.missing.push(...same);
    } else {
      // What can be bought in test mode should be there in live too, or customers would find it closed.
      const gaps = Object.keys(test.cfg.passProducts ?? {}).filter((k) => !live.cfg?.passProducts?.[k]);
      if (gaps.length > 0) live.missing.push(`DODO_LIVE_PASS_PRODUCTS (no product for ${gaps.join(', ')})`);
      if (test.cfg.products.familyYearly && !live.cfg.products.familyYearly) live.missing.push('DODO_LIVE_PRODUCT_FAMILY_YEARLY');
    }
  }
  for (const [mode, m] of [['test', test], ['live', live]] as const) {
    logInfo(`[billing] ${mode} keys: ${m.missing.length === 0 ? 'ready' : `${m.cfg ? 'not complete' : 'off'}, missing ${m.missing.join(', ')}`}`);
  }
  return { test: test.cfg, live: live.cfg, missing: { test: test.missing, live: live.missing }, untagged: 'test' };
}

/** The product ids in a *_PASS_PRODUCTS variable. A value that is not a JSON object of strings counts as none. */
function parsePassProducts(raw: string | undefined, name: string): Record<string, string> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, id]) => typeof id === 'string' && id.length > 0)) as Record<string, string>;
  } catch {
    logError(`[billing] ${name} is not valid JSON, so journey passes are off`);
    return {};
  }
}

/** Twilio Verify for the two-step code, with the optional fixed-code test numbers (never in production). */
export function smsFrom(config: Config): SmsVerifier {
  let real: SmsVerifier = noSmsVerifier;
  if (config.TWILIO_ACCOUNT_SID && config.TWILIO_AUTH_TOKEN && config.TWILIO_VERIFY_SERVICE_SID) {
    real = twilioVerify({ accountSid: config.TWILIO_ACCOUNT_SID, authToken: config.TWILIO_AUTH_TOKEN, serviceSid: config.TWILIO_VERIFY_SERVICE_SID });
    logInfo('[two-step] SMS codes: on (Twilio Verify)');
  } else {
    logInfo('[two-step] SMS codes: off (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_VERIFY_SERVICE_SID)');
  }
  const tests = parseTestNumbers(config.TWO_STEP_TEST_NUMBERS);
  if (tests.size > 0 && config.NODE_ENV === 'production') {
    logError('[two-step] TWO_STEP_TEST_NUMBERS is ignored in production');
    return real;
  }
  if (tests.size > 0) logInfo(`[two-step] ${tests.size} test number(s) use a fixed code and get no SMS`);
  return withTestNumbers(real, tests);
}

/** Builds the API from environment settings. Shared by the long-running server and Vercel. */
export function createFromEnv(): { app: Express; db: Db; config: Config; places: PlacesProvider } {
  const config = loadConfig();

  const store: Db =
    config.DB_DRIVER === 'supabase'
      ? new SupabaseDb(config.SUPABASE_URL as string, config.SUPABASE_SERVICE_ROLE_KEY as string)
      : new MemoryDb();
  const redisOn = !!config.UPSTASH_REDIS_REST_URL && !!config.UPSTASH_REDIS_REST_TOKEN;
  const db = redisOn
    ? withLiveCache(store, upstash(config.UPSTASH_REDIS_REST_URL as string, config.UPSTASH_REDIS_REST_TOKEN as string), `arrivo:${config.NODE_ENV}:`)
    : store;
  logInfo(`[redis] live cache: ${redisOn ? 'on (Upstash)' : 'off (set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN)'}`);

  const mailer = config.RESEND_API_KEY ? resendMailer({ apiKey: config.RESEND_API_KEY, from: config.MAIL_FROM }) : noopMailer;
  const places = config.GOOGLE_PLACES_API_KEY ? googlePlaces(config.GOOGLE_PLACES_API_KEY) : noPlaces;
  const photos =
    config.CLOUDINARY_CLOUD_NAME && config.CLOUDINARY_API_KEY && config.CLOUDINARY_API_SECRET
      ? cloudinary({ cloudName: config.CLOUDINARY_CLOUD_NAME, apiKey: config.CLOUDINARY_API_KEY, apiSecret: config.CLOUDINARY_API_SECRET })
      : noCloudinary;
  if (config.FIREBASE_SERVICE_ACCOUNT) {
    try {
      setPushSender(fcmSender(config.FIREBASE_SERVICE_ACCOUNT));
      logInfo('[push] on: Firebase push notifications are enabled');
    } catch (e) {
      logError(`[push] off: FIREBASE_SERVICE_ACCOUNT is not valid (${errorText(e)})`);
    }
  } else {
    logInfo('[push] off: FIREBASE_SERVICE_ACCOUNT is not set');
  }
  if (config.WHATSAPP_ACCESS_TOKEN && config.WHATSAPP_PHONE_NUMBER_ID && config.WHATSAPP_BUSINESS_NUMBER) {
    setWhatsAppSender(
      metaWhatsApp({
        accessToken: config.WHATSAPP_ACCESS_TOKEN,
        phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
        businessNumber: config.WHATSAPP_BUSINESS_NUMBER,
        apiVersion: config.WHATSAPP_API_VERSION,
        updateTemplate: config.WHATSAPP_TEMPLATE_UPDATE,
        language: config.WHATSAPP_TEMPLATE_LANG,
      }),
    );
    logInfo('[whatsapp] on: WhatsApp updates are enabled');
  } else {
    logInfo('[whatsapp] off: WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_BUSINESS_NUMBER is not set');
  }
  const routesKey =config.GOOGLE_ROUTES_API_KEY || config.GOOGLE_PLACES_API_KEY;
  const routing = routesKey ? googleRouting(routesKey) : noRouting;

  // Wikipedia, Wikidata and Commons need no key. Police and hospital lookups use the Places key.
  const nearby = config.GOOGLE_PLACES_API_KEY ? googleNearbyServices(config.GOOGLE_PLACES_API_KEY) : noNearbyServices;
  const extras = { wiki: wikipedia(), nearby, sms: smsFrom(config) };

  return { app: createApp(db, config, mailer, places, photos, routing, billingModesFrom(config), undefined, extras), db, config, places };
}
