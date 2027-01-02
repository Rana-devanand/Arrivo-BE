-- The way the traveller is really taking, after leaving the planned route. Contacts see this one.
-- route_polyline keeps the plan, because the detour safety check compares with it.
-- Additive only.
alter table public.journeys
  add column if not exists live_route_polyline text;
