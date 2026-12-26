-- One phone number belongs to one Arrivo account. Additive: only a new index, no row is changed.
-- Compares the digits only, so "+91 98765 43210" and "+919876543210" are the same number. An account that
-- asked to be deleted no longer holds its number.
--
-- FIRST run this. The index cannot be created while it returns rows; decide per number which account keeps it
-- and clear it on the others (update public.profiles set phone = null where id = '...'):
--
--   select regexp_replace(phone, '\D', '', 'g') as number, count(*), array_agg(id order by created_at) as accounts
--     from public.profiles
--    where phone is not null and deletion_requested_at is null
--    group by 1 having count(*) > 1;

create unique index if not exists profiles_phone_uq
  on public.profiles ((regexp_replace(phone, '\D', '', 'g')))
  where phone is not null and deletion_requested_at is null;
