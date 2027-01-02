# Arrivo backend

Node + TypeScript + Express API between the Flutter app and Supabase.

```
Flutter app ──(Supabase Auth: sign in)──> Supabase
     │
     └──(Bearer token)──> this API ──(service role)──> Supabase Postgres
```

The app signs in with Supabase and sends the access token to this API. The API
checks the token, then reads and writes the database. Every query is scoped to
the signed-in user, and row level security in the migration is a second layer.

## Journey checks and Family map

Apply `supabase/migrations/20261227000025_companion.sql` after the earlier migrations, before releasing the API. Keep the five-minute internal sweep enabled and test notifications on a staging account. Pausing hides the journey from the Family map and clears the pending prompt. The optional checks rely on recent GPS. The ten-minute response window starts when the server creates the prompt.

The app uses `POST /v1/companion/:id` for settings and replies. Family viewers use `GET /v1/companion/family` and `POST /v1/companion/:id/request`. Membership alone grants no access to locations. Check the billing product mappings in `.env.example` before enabling checkout. Each pack size and validity needs its own full-price product. Keep older per-journey IDs for pending webhook deliveries only.

## Quick start (no Supabase needed)

```bash
cd backend
cp .env.example .env        # DB_DRIVER=memory by default
npm install
npm run dev                 # http://localhost:4000
npm test
```

In memory mode data is lost on restart, and the token `dev:<name>` signs you in
(the app sends `dev:alex` in debug builds when no Supabase is configured).

## Connect your Supabase project

> **Use a NEW Supabase project for Arrivo.** Do not point this at another app's
> production database.

1. Create the project in the Supabase dashboard.
2. Open **SQL Editor**, paste the whole of
   `supabase/migrations/20261021000001_arrivo_core.sql` and run it. It only
   creates new objects (it never drops or alters existing ones).
3. Create `backend/.env` (it is gitignored) and fill in:

   ```
   DB_DRIVER=supabase
   SUPABASE_URL=https://<project-ref>.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=<service role / secret key>
   ```

   The service role key bypasses row level security. It stays on the server.
   Never put it in the app or in git.
4. `npm run dev`. `GET /health` should report `"db":"supabase"`.

### Sign-in providers

In **Authentication > Providers** enable Google and Apple (each needs its own
client id and secret from Google Cloud / Apple Developer). Under
**Authentication > URL Configuration > Redirect URLs** add:

```
com.arrivo.arrivo://login-callback/
```

For quick testing you can use the app's developer email sign-in (debug builds
only), which needs only the **Email** provider (turn off "Confirm email" while
developing).

## Run the app against this API

```bash
# Android emulator (reaches your PC at 10.0.2.2)
flutter run --dart-define=USE_BACKEND=true

# Real phone on the same Wi-Fi: use your PC's LAN address
flutter run -d <device> --dart-define=USE_BACKEND=true \
  --dart-define=API_BASE_URL=http://<PC-LAN-IP>:4000

# With Supabase sign-in
flutter run -d <device> --dart-define=USE_BACKEND=true \
  --dart-define=API_BASE_URL=http://<PC-LAN-IP>:4000 \
  --dart-define=SUPABASE_URL=https://<project-ref>.supabase.co \
  --dart-define=SUPABASE_PUBLISHABLE_KEY=<publishable or anon key>
```

On a real phone, Windows Firewall may ask to allow Node on port 4000. Allow it
on private networks.

## How invitations work

1. Alex adds a contact. The API returns an invite code like `ABCD-2345`, and the
   app shows it with Share and Copy.
2. The invited person installs Arrivo, signs in, opens **Contacts > Got an invite
   code?** and enters it. They see who invited them, then accept or decline.
3. Accepting links their account to the contact, so the contact becomes
   *Accepted*. Only accepted contacts can be chosen for a journey.
4. When Alex starts a journey and picks them, it appears under **Following now**
   on their Home screen (`GET /following`), until the journey ends.

Codes are rate limited, never reveal who owns them until you are signed in, and
cannot be used by two different people.

## Migrations

Run them in order with `supabase db push` (from `backend/`):

- `20261021000001_arrivo_core.sql`: tables, indexes, row level security.
- `20261021000002_contact_invites.sql`: invite code columns on `contacts`.
- `20261021000003_saved_places.sql`: saved places table with row level security.
- `20261021000006_track_token.sql`: private track token per journey (for the background service).
- `20261021000005_notifications_recent_places.sql`: in-app notifications and recently picked places.
- `20261021000004_route_and_plate.sql`: train and metro modes; planned route, origin and number plate photo on journeys.
- `20261108000014_journey_destination_details.sql`: `destination_image_url` and `destination_address` on journeys (the picture for "Repeat a trip", and the address the destination information language is read from).
- `20261107000013_api_cache.sql`: `api_cache`, the shared lookup cache for destination information and nearby services. Server-only (row level security on, no policies). Keys are places, never people.
- `20261226000023_code_invites.sql`: contacts may have only an invite code, and `app_share_url()` reads the Vault secret `arrivo_app_url`. Run it before deploying the backend that serves `/contacts/invite`.
- `20261109000015_coupons.sql`: `coupons`, the discount offers admins make (code, percentage, start and end, the Dodo discount id). Server-only (row level security on, no policies). Run it by hand in the Supabase SQL editor, and before deploying the backend that serves `/admin/coupons` and `/billing/offers`.
- `20270102000027_system_setting.sql`: `system_setting` (one row, `live_payments`, who changed it and when; server-only) and a `payment_mode` column on `subscriptions`, `journey_passes` and `coupons`. Run it **before** deploying the backend that reads it: without it nobody can start a payment and webhooks fail (Dodo sends them again).

## Environment

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `production` refuses the memory DB and dev routes |
| `PORT` | `4000` | |
| `DB_DRIVER` | `memory` | `supabase` for the real database |
| `SUPABASE_URL` | | required for `supabase` |
| `SUPABASE_SERVICE_ROLE_KEY` | | required for `supabase`, server only |
| `CORS_ORIGINS` | empty | browser origins only; mobile apps ignore it |
| `ENABLE_OVERDUE_JOB` | `false` | marks journeys overdue after the grace period |
| `ENABLE_DEV_ROUTES` | `false` | dev-only "accept contact" route; rejected in production |
| `WATCH_BASE_URL` | unset | forces the start of watch links. Leave it unset: production uses `SITE_URL` (`https://tryarrivo.com/watch`), everything else uses the website on this machine (`http://localhost:3000/watch`). A link is `<base>#<secret>`; the browser never sends the part after the # to the website |
| `SITE_URL` | `https://tryarrivo.com` in production | the live website: watch links, the origin the watch page may call this API from, and the billing return address |
| `WIKIMEDIA_CONTACT` | | an email or web address added to the User-Agent on calls to Wikipedia, Wikidata and Commons. Wikimedia answers fewer "too fast" (429) replies to clients that say who they are |
| `GOOGLE_PLACES_API_KEY` | | enables place search (Places API New + Geocoding). Empty = search answers 503, saved places still work |
| `GOOGLE_ROUTES_API_KEY` | falls back to `GOOGLE_PLACES_API_KEY` | Routes API key for distance, time and the path on the map. Without it, trips are straight-line estimates |
| `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` | | enables profile photos. The server signs each upload, the phone uploads straight to Cloudinary |
| `RESEND_API_KEY` | | enables invitation emails (Resend). Empty = no email, code sharing only |
| `FIREBASE_SERVICE_ACCOUNT` | | enables push notifications (Firebase Cloud Messaging). The service account key as JSON or base64. Empty = in-app notifications only. Phones register with `POST /v1/devices` and leave with `DELETE /v1/devices` |
| `SITE_URL` | | the Arrivo website. Checkout returns here (`/pricing/success`, `/pricing/cancelled`) and it is allowed by CORS |
| `DODO_TEST_API_KEY` / `DODO_LIVE_API_KEY` | | Dodo Payments API key of each mode. Which mode is used is a setting in the database, see "Live and test payments" |
| `DODO_TEST_WEBHOOK_SECRET` / `DODO_LIVE_WEBHOOK_SECRET` | | signing secret of each mode's webhook, both to `POST /v1/billing/webhook`. They must differ: the secret is what tells a test payment from a real one |
| `DODO_TEST_PASS_PRODUCTS` / `DODO_LIVE_PASS_PRODUCTS` | | JSON of the one-time journey pass products (see `.env.example`) |
| `DODO_TEST_PRODUCT_FAMILY_YEARLY` / `DODO_LIVE_PRODUCT_FAMILY_YEARLY` | | the product id of the Family Pack. Empty = Family shows "not open yet". Family members: `GET /v1/family`, `POST /v1/family/members {email}`, `DELETE /v1/family/members/:id` (unanswered invitations only), `GET /v1/family/invites`, `POST /v1/family/invites/:id/accept|decline` |
| `DODO_TEST_PRODUCT_PLUS_MONTHLY` / `_6_MONTHS` / `_YEARLY`, and `DODO_LIVE_...` | | Arrivo Plus subscriptions, no longer sold |
| `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`, `DODO_PASS_PRODUCTS`, `DODO_PRODUCT_...` | | the older names, without `TEST` or `LIVE`. They still work and always mean test mode. `DODO_MODE` is no longer read and can be removed: purchases saved before `payment_mode` existed count as test |
| `MAIL_FROM` | `Arrivo <invites@tryarrivo.com>` | sender; the domain must be verified in Resend |

### Live and test payments

`system_setting.live_payments` decides: `true` = real money, `false` (default) = Dodo test mode. An admin switches it in the
admin settings (website or app), or you edit the row in Supabase. No restart is needed.

- Starting a payment reads the setting from the database every time. Prices and lists may be up to 10 seconds behind (the public price list 30).
- Live cannot be switched on from the admin settings while live keys or products are missing; the answer names them. Test can always be switched on.
- Only new payments follow the switch. Each purchase is saved with its `payment_mode`, and renewals, cancellations, the customer portal and ending an offer use that mode's keys.
- What was paid in test mode gives access only while test mode is on. What was paid live always counts.
- A person has one subscription row: a live subscription replaces a test one, never the other way round.
- Setting cannot be read: the last known value is used for up to 5 minutes, then starting a payment answers 503. It never falls back to test, which would let people pay with a test card.

### Live cache (Upstash Redis, optional)

Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` and the live map polls are answered from Redis
(`src/db/cachedDb.ts`). Use one Redis database per environment, in the same region as the API.

- The database stays the truth: changes are written there first, then the Redis copy is replaced.
- Locations are saved to the database once a minute per journey, and when the journey ends.
- A row edited by hand in Supabase can take up to 60 seconds to show.
- Redis down or not set: everything uses the database.

## Logs: did the notification go out?

Search the log for `[push]` and `[progress]`. Lines never contain tokens, coordinates, place names or emails, only ids, counts and Firebase error codes. On Vercel: Project > Logs (or `vercel logs <deployment-url>`).

| Line | Meaning |
|---|---|
| `[push] on: ...` / `[push] off: FIREBASE_SERVICE_ACCOUNT is not set` | Start-up. If it says off, no push is ever sent. |
| `[push] fcm type=journey_progress sent=1 failed=0` | Firebase accepted it for 1 phone. |
| `[push] fcm type=... sent=0 failed=1 errors=messaging/registration-token-not-registered x1` | Firebase refused. The error code says why; dead devices are removed. |
| `[push] skip type=... reason=no_devices` | The contact has no registered phone (they have not opened the app and allowed notifications). |
| `[push] failed type=... reason=<code>` | Could not call Firebase at all (bad or missing key, network). |
| `[progress] update sent journey=<id> every=15min contacts=2 place=local` | A progress update was sent. `place` is `local` (road and area), `regional` (city and state) or `none` (no place named). |
| `[progress] place lookup failed, sending without a place: ...` | The Geocoding call failed; the update still went, without a place. |

"sent" means Firebase accepted the message, not that the phone showed it.

## API

All routes are under `/v1` and need `Authorization: Bearer <token>`, except
`/health` and `GET /v1/watch/:token`.

| Method | Path | What it does |
|---|---|---|
| GET / PUT | `/me` | read / update your profile (name, phone, photo address, `countryCode`). Includes your sign-in email and `role` (read-only) |
| GET | `/admin/users` | ADMIN only: every user with email, phone, country, role and journey counts |
| GET | `/admin/payments` | ADMIN only: the newest payments read from Dodo (up to 500, `truncated` says there may be more): person, amount in the smallest unit, currency, status, kind, way of paying, refund and dispute status. No card details, invoice links or customer ids. Never cached. 503 when payments are not set up, 502 when Dodo cannot be reached |
| GET / PUT | `/admin/settings/payments` | ADMIN only: whether payments are live, who changed it and when, and which keys are missing per mode (names, never values) / switch with `{live: true or false}`. 409 `live_not_ready` while live keys are missing |
| GET / POST | `/admin/coupons` | ADMIN only: list every discount offer (status `scheduled`, `live` or `ended`) / make one `{code, title, percentOff, startsAt, endsAt}`. Creates the Dodo discount first (first payment only, same window), then saves it; 409 for a used code, 503 when payments are not set up |
| POST | `/admin/coupons/:id/end` | ADMIN only: end an offer now (deletes the Dodo discount first; safe to repeat) |
| GET | `/billing/offers` | the offers valid right now (`code`, `title`, `percentOff`, `endsAt` only), never cached. For the website and, later, the app |
| POST | `/billing/checkout-session` | website only, the caller's own account: `{plan, coupon?}`. A `coupon` must be a live offer (400 otherwise) |
| POST | `/internal/safety-timers` | scheduler only: tells the contacts of people whose safety timer ran out. Vercel: call it every minute (see migration `20261227000024_safety_timer_alerts.sql`). A long-running server does it itself every 30 seconds |
| POST | `/internal/sweep` | scheduler only (`Authorization: Bearer CRON_SECRET`): overdue, due progress updates, "location stopped" alerts. Supabase `pg_cron` calls it every 5 min (see migration `20261102000011_sweep.sql`) |
| POST | `/track/:token/sharing` | the phone's service says sharing is paused or resumed `{ paused }` |
| GET | `/admin/notifications?limit=` | ADMIN only: newest saved notifications (default 300, max 1000) with recipient, traveller, message and place name. Never coordinates |
| GET | `/admin/journey-activity` | ADMIN only: per user the journey count, and per journey the notifications sent, recipients and place names |
| GET | `/admin/users/:id/journeys` | ADMIN only: that user's last 100 journeys, without coordinates, route, photo or tokens |
| POST | `/admin/users/:id/journeys/:journeyId/complete` | ADMIN only: mark a running journey as completed for the traveller (safe to repeat; 409 when it was cancelled). `arrivedAt` stays empty, and the contacts and the traveller are told that Arrivo closed it, never that they arrived safely |
| POST | `/me/avatar/ticket` | signed, one-user permit to upload a profile photo to Cloudinary |
| DELETE | `/me` | request account deletion (ends a journey in progress first) |
| POST | `/devices` | save a push token |
| GET / POST | `/contacts` | list / invite a contact (phone or email). Returns an 8-character `inviteCode` |
| DELETE | `/contacts/:id` | remove a contact (loses access immediately) |
| POST | `/contacts/:id/resend` | the invite code again, to share once more |
| POST | `/contacts/invite` `{another?}` | an invite code to share, without a name, phone or email. An unused code is given again unless `another` is true |
| GET | `/app-link` | where people get the app: the Supabase Vault secret `arrivo_app_url`, read on every call, so a change needs no redeploy. `null` when not set |
| GET | `/invitations/pending` | invitations sent to the email you signed in with (verified emails only), so no code is needed |
| GET | `/invitations/:code` | the invited person previews who invited them |
| POST | `/invitations/:code/accept`, `/decline` | the invited person answers; accepting links their account |
| GET | `/places/search?q=&lat=&lng=&lang=&session=` | place suggestions (India first, villages included) |
| GET | `/places/details?placeId=` | coordinates and address of a suggestion |
| GET | `/places/reverse?lat=&lng=` | address for a pin or current location |
| GET / POST | `/places/saved` | list / save a place (Home, Work, other; max 30) |
| DELETE | `/places/saved/:id` | remove a saved place |
| GET | `/routes/plan?oLat&oLng&dLat&dLng&mode=[&boardLat&boardLng&boardName&alightLat&alightLng&alightName&access&egress]` | distance, time, path and legs (walk to station, train/metro, walk) for walk, bike, car, train or metro. Falls back to an estimate (`estimated: true`) |
| POST | `/journeys/photo-ticket` | signed permit to upload a number plate photo to Cloudinary |
| GET | `/notifications` | invitations waiting for you plus stored events (accepted invite, journey started/arrived/cancelled/late, shared ride photo, SOS, and for admins `new_user`: someone signed in for the first time); also returns `unread` |
| GET | `/notifications/unread-count` | number of unread items (for the bell badge) |
| POST | `/notifications/read` | mark some (or all) read |
| GET / POST / DELETE | `/places/recent` | places the person picked before (so search can skip the paid lookup) |
| GET | `/routes/stations?lat&lng&mode=train|metro` | nearest railway / metro stations to a place (Google Places), closest first. 503 when every search failed (never an empty list by mistake) |
| GET | `/routes/availability?oLat&oLng&dLat&dLng` | each mode as `available`, `estimate` or `unavailable` with a `reason` (and `retry` when the check failed). Rules in `src/domain/modeAvailability.ts` (FR-JRN-11) |
| POST | `/track/:token/location` | public: the phone's background service sends location with the journey's private track token (no sign-in). 410 once the journey ends |
| GET | `/trusting` | people whose trusted contact I am |
| GET | `/following` | journeys in progress that others shared with you |
| POST | `/journeys` | start a journey (accepted contacts only, one at a time) |
| GET | `/journeys`, `/journeys/active`, `/journeys/:id` | history, current, one |
| PATCH | `/journeys/:id` | change the arrival time (also clears "overdue") |
| POST | `/journeys/:id/complete`, `/cancel` | end a journey (idempotent) |
| POST | `/journeys/:id/location` | upload up to 100 location points |
| POST / DELETE | `/journeys/:id/watch-link` | create / revoke a watch link |
| GET | `/watch/:token` | public, read-only data for the website's watch page (`/watch#<secret>`): status, `sharingPaused`, destination, route and last location while the journey runs. After it ends the link stays open for 2 hours and shows only the outcome, never a location |
| GET / POST / DELETE | `/safety/timer` | safety timer: `{minutes, lat?, lng?, locatedAt?}` starts it (409 without an accepted contact). When it runs out the contacts are told (`timer_expired`); DELETE is "I'm safe" and, if they were already told, tells them that too (`timer_safe`) |
| POST | `/safety/sos` | SOS: `{journeyId?, lat?, lng?, locatedAt?}`. Alerts every accepted contact (app, push, WhatsApp when set up). The alert in their app holds the place and the sender's name and phone number; the push never does. Returns `reached` (people really alerted) and `delivery` (`sent` or `no_contacts`); 503 `sos_not_delivered` when nobody could be alerted |
| GET | `/destination/info?lat&lng&name[&city][&region][&country]` | what to read about a destination (FR-DST-01): summary, history, facts, up to 12 sights within 10 km, and `local` (the article in the language of the state or country, from `region` and `country`, see `domain/localLanguage.ts`) when there is one. Wikipedia, Wikidata and Commons need no key. Cached 30 days in `api_cache`; 404 when nothing is written, 502 when every search failed (never "nothing written" by mistake) |
| GET | `/destination/place?title` | one sight: description, image, coordinates (cached) |
| GET | `/destination/photos?lat&lng[&radius]` | freely licensed Commons photos near a point, each with credit and licence (cached). A separate call because Commons is the slowest part |
| GET | `/emergency/nearby?lat&lng` | police stations and hospitals within 40 km (Google Places, 10 each, with phone numbers), nearest first. Cached per 1 km cell for at most 30 days (FR-SAF-02) |

Errors look like `{ "error": { "code", "message", "details?" } }`.

## Security notes

- Tokens are verified with Supabase on every request (cached for 30 seconds).
- Ownership is enforced in code (`owner_id = user`) and by row level security.
- Only **accepted** contacts can follow a journey. Removing a contact revokes
  access to journeys in progress.
- Request bodies, query strings, tokens and coordinates are never logged.
- The watch link shows the first name, status, destination and last location
  only while the journey is in progress; it is closed when the journey ends.
- `helmet`, a request size limit and rate limits are on (stricter on `/watch`).

## Not built yet

- Push notifications to the phone (FCM/APNs). Events are saved and shown in the in-app Notifications screen, which the app checks every 15 seconds. Overdue alerts are not yet written as notifications.
- Sending invitations by SMS (email works once RESEND_API_KEY is set). The app also shows the invite code to share by hand.
- The app uploading live location (the endpoint is ready; needs the phone's
  background location code).
- Subscriptions and billing.

## Deploy on Vercel

The repo includes `vercel.json` and `api/index.js`. Vercel runs the API as one serverless function (no port, no timers).

1. Import the `backend` folder as the project root. Build command `npm run build` (already in vercel.json).
2. In Project Settings > Environment Variables set: `NODE_ENV=production`, `DB_DRIVER=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SITE_URL`, and the optional keys (`GOOGLE_PLACES_API_KEY`, `RESEND_API_KEY`, `CLOUDINARY_*`). If any required one is missing the function fails at start (500 FUNCTION_INVOCATION_FAILED); the Vercel logs name the missing setting.
3. Check `https://<project>.vercel.app/health`.
4. Overdue journeys: Vercel has no timer, so set `CRON_SECRET` (16+ characters) and call `GET /v1/internal/overdue` every minute with `Authorization: Bearer <CRON_SECRET>` (Vercel Cron on a paid plan, or any pinger).
5. Two-step sign-in (optional, FR-ACC-11): the API texts a code with Twilio Verify (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID`; run migration `20261212000021_two_step.sql`) at `/v1/two-step/status|send|verify`. Set `REQUIRE_2FA=true` to answer 403 `two_step_required` on every other route until the sign-in has entered the code. Leave it `false` until the app and the website both ask for the code. `TWO_STEP_TEST_NUMBERS=919876543210=123456` gives test numbers a fixed code with no SMS (ignored when `NODE_ENV=production`).

Serverless limits to know: a function can run for at most the plan limit, rate limiting is per instance, and the first request after a quiet period is slower (cold start).
