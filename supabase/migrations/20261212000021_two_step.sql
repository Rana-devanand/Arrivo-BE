-- Two-step sign-in (FR-ACC-11): the phone each person confirmed, and which sign-in sessions entered their SMS code.
-- Additive. Run by a person in the Supabase SQL editor. Only the server (service role) reads or writes these tables.

create table if not exists public.two_step_phones (
  user_id uuid primary key references auth.users(id) on delete cascade,
  phone text not null,
  created_at timestamptz not null default now()
);

-- session_key is the `session_id` claim of the person's Supabase access token.
create table if not exists public.two_step_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  session_key text not null,
  confirmed_at timestamptz not null default now(),
  primary key (user_id, session_key)
);

-- No policies on purpose: with row level security on, the app (anon / signed-in role) cannot read or change them.
alter table public.two_step_phones enable row level security;
alter table public.two_step_sessions enable row level security;
