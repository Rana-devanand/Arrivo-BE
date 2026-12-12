-- Journey passes: journeys bought once (no renewal), FR-BIL-13.
-- Additive. Run by a person in the Supabase SQL editor.

create table if not exists public.journey_passes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('everyday', 'frequent', 'single')),
  months int not null check (months between 1 and 24),
  journeys int not null check (journeys between 1 and 1000),
  amount_cents int not null default 0,
  -- Dodo's payment id. One payment makes one pass, however often the webhook arrives.
  payment_id text not null unique,
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists journey_passes_user_idx on public.journey_passes (user_id, created_at desc);

alter table public.journey_passes enable row level security;

drop policy if exists "journey_passes select own" on public.journey_passes;
create policy "journey_passes select own" on public.journey_passes
  for select using (auth.uid() = user_id);

-- Which pass a journey was paid from. Null: one of the free journeys of the month.
alter table public.journeys add column if not exists pass_id uuid references public.journey_passes(id) on delete set null;
create index if not exists journeys_owner_started_idx on public.journeys (owner_id, started_at desc);
