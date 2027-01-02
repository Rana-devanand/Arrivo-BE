import cors from 'cors';
import express, { type Express } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';

import { siteOrigins, watchBaseUrl, type Config } from './config.js';
import type { Db } from './db/types.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { noopMailer, type Mailer } from './lib/mailer.js';
import { noCloudinary, type Cloudinary } from './lib/cloudinary.js';
import { noPlaces, type PlacesProvider } from './lib/places.js';
import { noRouting, type RoutingProvider } from './lib/routing.js';
import type { BillingConfig } from './lib/dodo.js';
import { createPayments, onlyMode, withPaidAccess, type BillingModes } from './lib/paymentMode.js';
import type { RatesProvider } from './lib/rates.js';
import { noNearbyServices, type NearbyServicesProvider } from './lib/nearbyServices.js';
import { setLandmarkSource } from './lib/landmarks.js';
import { noWiki, type WikiProvider } from './lib/wiki.js';
import { noSmsVerifier, type SmsVerifier } from './lib/smsVerify.js';
import { twoStepRoutes } from './routes/twoStep.js';
import { adminRoutes } from './routes/admin.js';
import { destinationRoutes } from './routes/destination.js';
import { billingRoutes, type WithRawBody } from './routes/billing.js';
import { familyRoutes } from './routes/family.js';
import { householdRoutes } from './routes/household.js';
import { planRoutes } from './routes/plan.js';
import { notificationRoutes } from './routes/notifications.js';
import { trackRoutes } from './routes/track.js';
import { placeRoutes } from './routes/places.js';
import { contactRoutes } from './routes/contacts.js';
import { invitationRoutes } from './routes/invitations.js';
import { companionRoutes } from './routes/companion.js';
import { journeyRoutes } from './routes/journeys.js';
import { profileRoutes } from './routes/profile.js';
import { mealRoutes } from './routes/meals.js';
import { replyRoutes } from './routes/replies.js';
import { safetyRoutes } from './routes/safety.js';
import { watchRoutes } from './routes/watch.js';
import { whatsappRoutes } from './routes/whatsapp.js';
import { internalRoutes } from './routes/internal.js';

export function createApp(
  store: Db,
  config: Pick<Config, 'CORS_ORIGINS' | 'ENABLE_DEV_ROUTES' | 'DB_DRIVER'> &
    Partial<Pick<Config, 'REQUIRE_2FA' | 'WATCH_BASE_URL' | 'SITE_URL' | 'NODE_ENV' | 'WHATSAPP_APP_SECRET' | 'WHATSAPP_VERIFY_TOKEN'>> & {
      CRON_SECRET?: string;
    },
  mailer: Mailer = noopMailer,
  places: PlacesProvider = noPlaces,
  photos: Cloudinary = noCloudinary,
  routing: RoutingProvider = noRouting,
  /** The Dodo settings of both modes, or of the only one there is. */
  billing: BillingModes | BillingConfig | null = null,
  rates?: RatesProvider,
  extras: { wiki?: WikiProvider; nearby?: NearbyServicesProvider; sms?: SmsVerifier } = {},
): Express {
  // The wiki lookup is shared with the "passing near" notifications (FR-NOT-18), which run outside a request too.
  setLandmarkSource(extras.wiki ?? null);
  const payments = createPayments(store, billing && 'untagged' in billing ? billing : onlyMode(billing));
  // Everything below asks this one who has paid, so a test payment gives nothing while payments are live.
  const db = withPaidAccess(store, payments);
  const app = express();
  app.disable('x-powered-by');
  // Behind a proxy (Cloud Run, which sets K_SERVICE, Vercel, Render...) the real client address is in
  // X-Forwarded-For. Without this every user shares one rate limit.
  if (process.env.TRUST_PROXY || process.env.VERCEL || process.env.K_SERVICE) app.set('trust proxy', 1);
  app.use(helmet());
  // Read by requireAuth: with two-step sign-in on, a token that has not passed the SMS code is refused.
  app.use((req, _res, next) => {
    req.twoStepRequired = config.REQUIRE_2FA === 'true';
    next();
  });

  const origins = config.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  // The watch page runs on the website and calls this API from the browser.
  origins.push(...siteOrigins(config));
  // The website calls the checkout from the browser, so its address is always allowed.
  const siteUrl = payments.all()[0]?.siteUrl;
  if (siteUrl) {
    // With and without "www.", so either address of the website can start a payment.
    const site = new URL(siteUrl);
    origins.push(site.origin);
    const other = site.hostname.startsWith('www.') ? site.hostname.slice(4) : `www.${site.hostname}`;
    origins.push(`${site.protocol}//${other}${site.port ? `:${site.port}` : ''}`);
  }
  // Mobile apps do not send an Origin header; this only affects browsers.
  app.use(cors({ origin: origins.length ? origins : false }));
  // The raw bytes are kept for the payment webhook, whose signature covers them exactly.
  app.use(
    express.json({
      limit: '100kb',
      verify: (req, _res, buf) => {
        (req as WithRawBody).rawBody = Buffer.from(buf);
      },
    }),
  );

  // Minimal request log. Never logs bodies, query strings, tokens or coordinates.
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const path = req.path.replace(/\/(watch|track)\/[^/]+/, '/$1/:token');
      if (process.env.NODE_ENV !== 'test') console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - start}ms`);
    });
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, db: config.DB_DRIVER });
  });

  // Per-IP safety net for the whole API.
  app.use('/v1', rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false }));

  // Public routes first (no sign-in), then authenticated ones.
  app.use('/v1', watchRoutes(db));
  app.use('/v1', internalRoutes(db, config.CRON_SECRET, places));
  // Public (the background service has no sign-in): keep it before the signed-in routers.
  app.use('/v1', trackRoutes(db, places));
  // Plans, the website's checkout and Dodo's webhook are public; the routes that need a
  // sign-in say so themselves. It must come before the routers that require one for everything.
  app.use('/v1', billingRoutes(db, store, payments, rates));
  // Meta's WhatsApp webhook: public, checked by its own verify token and signature.
  app.use('/v1', whatsappRoutes(db, { verifyToken: config.WHATSAPP_VERIFY_TOKEN, appSecret: config.WHATSAPP_APP_SECRET }));
  // The SMS code after sign-in. Before every router that needs a confirmed sign-in, so it is reachable without one.
  app.use('/v1', twoStepRoutes(db, extras.sms ?? noSmsVerifier));
  app.use('/v1', profileRoutes(db, photos));
  app.use('/v1', replyRoutes(db));
  app.use('/v1', mealRoutes(db, { photos }));
  app.use('/v1', adminRoutes(db, payments));
  app.use('/v1', contactRoutes(db, { devRoutes: config.ENABLE_DEV_ROUTES === 'true', mailer }));
  app.use('/v1', invitationRoutes(db));
  app.use('/v1', householdRoutes(db));
  app.use('/v1', familyRoutes(db));
  app.use('/v1', placeRoutes(db, places));
  app.use('/v1', planRoutes(db, routing));
  app.use('/v1', notificationRoutes(db));
  app.use('/v1', journeyRoutes(db, { watchBaseUrl: watchBaseUrl(config), photos, places }));
  app.use('/v1', companionRoutes(db));
  app.use('/v1', safetyRoutes(db));
  app.use('/v1', destinationRoutes(db, extras.wiki ?? noWiki, extras.nearby ?? noNearbyServices));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
