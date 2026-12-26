-- Invites that are only a code: the inviter shares it, and no phone number or email is asked for.
alter table public.contacts drop constraint if exists contact_has_channel;
alter table public.contacts
  add constraint contact_has_channel check (phone is not null or email is not null or invite_code is not null);

-- Where people get the app. It is sent along with an invite code.
-- Add or change it in the dashboard (Integrations > Vault) as a secret named arrivo_app_url, or here:
--   select vault.create_secret('https://YOUR-APP-LINK', 'arrivo_app_url');
create extension if not exists supabase_vault with schema vault;

create or replace function public.app_share_url()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'arrivo_app_url' limit 1
$$;

-- Only the backend may call it.
revoke all on function public.app_share_url() from public, anon, authenticated;
grant execute on function public.app_share_url() to service_role;
