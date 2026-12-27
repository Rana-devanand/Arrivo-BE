-- Private per-journey preferences, check-in state and optional shared battery snapshot.
alter table public.journeys add column if not exists companion jsonb not null default '{"version":0}'::jsonb;
