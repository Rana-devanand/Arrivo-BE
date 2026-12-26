-- Answers to notifications that have buttons ("I'm fine", or a typed reply). Additive only: one new table.
-- Run by a person in the SQL editor.
--
-- Written by the API (service role) when the phone sends an answer. client_id is made by the phone, so a
-- phone that sends the same answer twice (bad network) saves it once.
create table if not exists public.push_replies (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  client_id text not null,
  kind text not null check (kind in ('im_fine', 'reply')),
  reply_text text,
  notification_title text,
  answered_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (owner_id, client_id)
);

create index if not exists push_replies_owner_created_idx on public.push_replies (owner_id, created_at desc);

alter table public.push_replies enable row level security;

drop policy if exists push_replies_own on public.push_replies;
create policy push_replies_own on public.push_replies for all
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
