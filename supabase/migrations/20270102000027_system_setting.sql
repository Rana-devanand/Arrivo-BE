-- Live or test payments, switched from the database (or the admin settings) instead of an environment variable.
-- Additive only: one new table with one row, and a payment_mode column on three tables.
-- Run it before deploying the backend that reads it. Secrets never go in here: the keys stay on the server.

-- One row for the whole system. live_payments: true = real money (Dodo live), false = Dodo test mode.
create table if not exists public.system_setting (
  id boolean primary key default true check (id),
  live_payments boolean not null default false,
  updated_at timestamptz not null default now(),
  -- The admin who changed it last. Null: changed by hand in Supabase, or never changed.
  updated_by uuid references auth.users (id) on delete set null
);
insert into public.system_setting (id) values (true) on conflict (id) do nothing;

-- Changed by hand (the table editor sets only live_payments): note when, and do not leave the last admin's name on it.
create or replace function public.system_setting_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.live_payments is distinct from old.live_payments and new.updated_at is not distinct from old.updated_at then
    new.updated_at := now();
    new.updated_by := null;
  end if;
  return new;
end;
$$;
drop trigger if exists system_setting_touch on public.system_setting;
create trigger system_setting_touch before update on public.system_setting
  for each row execute function public.system_setting_touch();

-- Only the server (service role) may read or change it: row level security with no policy, and no grants.
alter table public.system_setting enable row level security;
revoke all on table public.system_setting from anon, authenticated;

-- Which Dodo mode each record was paid (or made) in, so a test payment never counts as a real one and a
-- subscription is always managed in its own mode. Null: from before this column, when everything was test mode.
alter table if exists public.subscriptions add column if not exists payment_mode text check (payment_mode in ('test', 'live'));
alter table if exists public.journey_passes add column if not exists payment_mode text check (payment_mode in ('test', 'live'));
alter table if exists public.coupons add column if not exists payment_mode text check (payment_mode in ('test', 'live'));
