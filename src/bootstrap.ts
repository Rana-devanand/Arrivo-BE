import type { Express } from 'express';

import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { MemoryDb } from './db/memoryDb.js';
import { SupabaseDb } from './db/supabaseDb.js';
import type { Db } from './db/types.js';
import { cloudinary, noCloudinary } from './lib/cloudinary.js';
import { noopMailer, resendMailer } from './lib/mailer.js';
import { googlePlaces, noPlaces, type PlacesProvider } from './lib/places.js';
import type { BillingConfig } from './lib/dodo.js';
import { errorText, logError, logInfo } from './lib/log.js';
import { fcmSender, setPushSender } from './lib/push.js';
import { googleRouting, noRouting } from './lib/routing.js';
import { metaWhatsApp, setWhatsAppSender } from './lib/whatsapp.js';
import { googleNearbyServices, noNearbyServices } from './lib/nearbyServices.js';
import { wikipedia } from './lib/wiki.js';

/** Dodo Payments settings, or null when billing is not fully set up (paid plans then say "not open yet"). */
export function billingFrom(config: Config): BillingConfig | null {
  const {
    SITE_URL: siteUrl,
    DODO_API_KEY: apiKey,
    DODO_WEBHOOK_SECRET: webhookSecret,
    DODO_PRODUCT_PLUS_MONTHLY: monthly,
    DODO_PRODUCT_PLUS_6_MONTHS: sixMonths,
    DODO_PRODUCT_PLUS_YEARLY: yearly,
  } = config;
  const passProducts = parsePassProducts(config.DODO_PASS_PRODUCTS);
  const sellsPasses = Object.keys(passProducts).length > 0;
  const sellsPlus = !!monthly && !!sixMonths && !!yearly;
  if (!siteUrl || !apiKey || !webhookSecret || (!sellsPlus && !sellsPasses)) {
    logInfo('[billing] off: set SITE_URL, DODO_API_KEY, DODO_WEBHOOK_SECRET and DODO_PASS_PRODUCTS (or the three DODO_PRODUCT_PLUS_* ids) to turn paid plans on');
    return null;
  }
  logInfo(`[billing] on (${config.DODO_MODE} mode)${sellsPasses ? `, journey passes: ${Object.keys(passProducts).length} products` : ''}`);
  if (config.NODE_ENV === 'production' && config.DODO_MODE === 'test') {
    logInfo('[billing] warning: Dodo is in TEST mode on a production server. Real customers cannot pay until DODO_MODE=live with live keys.');
  }
  const familyYearly = config.DODO_PRODUCT_FAMILY_YEARLY;
  return {
    apiKey,
    webhookSecret,
    mode: config.DODO_MODE,
    // Subscriptions are no longer sold. Without their ids those plans say "not open yet".
    products: { monthly: monthly ?? '', sixMonths: sixMonths ?? '', yearly: yearly ?? '', ...(familyYearly ? { familyYearly } : {}) },
    passProducts,
    siteUrl: siteUrl.replace(/\/+$/, ''),
  };
}

/** The product ids in DODO_PASS_PRODUCTS. A value that is not a JSON object of strings counts as none. */
function parsePassProducts(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, id]) => typeof id === 'string' && id.length > 0)) as Record<string, string>;
  } catch {
    logError('[billing] DODO_PASS_PRODUCTS is not valid JSON, so journey passes are off');
    return {};
  }
}

/** Builds the API from environment settings. Shared by the long-running server and Vercel. */
export function createFromEnv(): { app: Express; db: Db; config: Config; places: PlacesProvider } {
  const config = loadConfig();

  const db: Db =
    config.DB_DRIVER === 'supabase'
      ? new SupabaseDb(config.SUPABASE_URL as string, config.SUPABASE_SERVICE_ROLE_KEY as string)
      : new MemoryDb();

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
  const extras = { wiki: wikipedia(), nearby };

  return { app: createApp(db, config, mailer, places, photos, routing, billingFrom(config), undefined, extras), db, config, places };
}
