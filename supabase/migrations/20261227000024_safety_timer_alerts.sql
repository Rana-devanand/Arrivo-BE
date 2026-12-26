-- The safety timer now alerts the contacts when it runs out (before, it was only stored).
-- Additive only: four new columns and an index.

alter table public.safety_timers
  -- When the contacts were told. Null while the timer runs.
  add column if not exists alerted_at timestamptz,
  -- Where the person was when they started it, and when the phone was there.
  add column if not exists lat double precision,
  add column if not exists lng double precision,
  add column if not exists located_at timestamptz;

create index if not exists safety_timers_due on public.safety_timers (ends_at) where alerted_at is null;

-- ---------------------------------------------------------------------------
-- A server that keeps running (Docker, Northflank, your PC) looks every 30 seconds by itself: nothing to do.
--
-- ONLY on Vercel: schedule the check every minute in the SQL editor. It needs the same Vault secret as
-- 'arrivo-sweep' (see 20261102000011_sweep.sql). Without it the 5-minute sweep still does it, up to 5 minutes late.
--
--   select cron.schedule(
--     'arrivo-safety-timers',
--     '* * * * *',
--     $$
--     select net.http_post(
--       url     := 'https://YOUR-API.vercel.app/v1/internal/safety-timers',
--       headers := jsonb_build_object(
--         'Authorization',
--         'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'arrivo_cron_secret')
--       ),
--       body    := '{}'::jsonb,
--       timeout_milliseconds := 25000
--     );
--     $$
--   );
