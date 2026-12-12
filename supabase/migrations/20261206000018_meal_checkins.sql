-- Meal check-ins (FR-NOT-17): on a trip of 6 hours or more the traveller is asked about
-- breakfast, lunch and dinner, and their contacts hear the answer. Additive only.
--   journeys.meal_checkins     the traveller's switch (off by default for old journeys)
--   journeys.tz_offset_minutes the phone's offset from UTC, so "lunch" is the traveller's own lunch
--   meal_checkins              one question per journey, meal and local day, and its answer

alter table public.journeys
  add column if not exists meal_checkins boolean not null default false,
  add column if not exists tz_offset_minutes integer check (tz_offset_minutes between -720 and 840);

create table if not exists public.meal_checkins (
  id uuid primary key default gen_random_uuid(),
  journey_id uuid not null references public.journeys(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  meal text not null check (meal in ('breakfast', 'lunch', 'dinner')),
  local_day date not null,
  asked_at timestamptz not null default now(),
  answered_at timestamptz,
  answer text check (answer in ('ate', 'reply', 'photo')),
  reply_text text,
  photo_url text,
  unique (journey_id, meal, local_day)
);

create index if not exists meal_checkins_owner_idx on public.meal_checkins (owner_id, asked_at desc);

alter table public.meal_checkins enable row level security;
drop policy if exists meal_checkins_own on public.meal_checkins;
create policy meal_checkins_own on public.meal_checkins for select using (owner_id = auth.uid());
