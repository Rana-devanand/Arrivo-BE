-- "Passing near a famous place" notifications for the traveller (FR-NOT-18). Additive only.
--   journeys.place_alerts       the traveller's switch (off for older journeys)
--   journey_place_alerts        which places were already told about on a journey (once each, with a cap)

alter table public.journeys
  add column if not exists place_alerts boolean not null default false;

create table if not exists public.journey_place_alerts (
  journey_id uuid not null references public.journeys(id) on delete cascade,
  place_key text not null,
  title text not null,
  sent_at timestamptz not null default now(),
  primary key (journey_id, place_key)
);

alter table public.journey_place_alerts enable row level security;
-- Only the server (service role) reads and writes it; no policy means no direct access.
