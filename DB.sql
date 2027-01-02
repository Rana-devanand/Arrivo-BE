-- WARNING: This schema is for context only and is not meant to be run.
-- Table order and constraints may not be valid for execution.

CREATE TABLE public.profiles (
  id uuid NOT NULL,
  display_name text NOT NULL DEFAULT ''::text,
  phone text,
  avatar_url text,
  deletion_requested_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  country_code text CHECK (country_code ~ '^[A-Z]{2}$'::text),
  user_role text NOT NULL DEFAULT 'USER'::text CHECK (user_role = ANY (ARRAY['USER'::text, 'ADMIN'::text])),
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id)
);
CREATE TABLE public.contacts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  name text NOT NULL,
  phone text,
  email text,
  status USER-DEFINED NOT NULL DEFAULT 'invited'::contact_status,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  invite_code text,
  contact_user_id uuid,
  accepted_at timestamp with time zone,
  CONSTRAINT contacts_pkey PRIMARY KEY (id),
  CONSTRAINT contacts_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id),
  CONSTRAINT contacts_contact_user_id_fkey FOREIGN KEY (contact_user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.journeys (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  destination_name text NOT NULL,
  destination_lat double precision,
  destination_lng double precision,
  origin_name text NOT NULL DEFAULT ''::text,
  mode USER-DEFINED NOT NULL DEFAULT 'car'::travel_mode,
  status USER-DEFINED NOT NULL DEFAULT 'active'::journey_status,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  expected_arrival timestamp with time zone NOT NULL,
  arrived_at timestamp with time zone,
  ended_at timestamp with time zone,
  vehicle text NOT NULL DEFAULT ''::text,
  note text NOT NULL DEFAULT ''::text,
  late_check_in boolean NOT NULL DEFAULT true,
  grace_minutes integer NOT NULL DEFAULT 10 CHECK (grace_minutes >= 1 AND grace_minutes <= 60),
  auto_arrival boolean NOT NULL DEFAULT true,
  notify_on_start boolean NOT NULL DEFAULT true,
  distance_km numeric NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  origin_lat double precision,
  origin_lng double precision,
  route_polyline text,
  live_route_polyline text,
  route_steps jsonb,
  vehicle_image_url text,
  track_token text,
  update_interval_minutes integer CHECK (update_interval_minutes IS NULL OR update_interval_minutes >= 10 AND update_interval_minutes <= 720),
  last_progress_at timestamp with time zone,
  stale_alert_at timestamp with time zone,
  sharing_paused boolean NOT NULL DEFAULT false,
  destination_image_url text,
  destination_address text,
  CONSTRAINT journeys_pkey PRIMARY KEY (id),
  CONSTRAINT journeys_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.journey_contacts (
  journey_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  CONSTRAINT journey_contacts_pkey PRIMARY KEY (journey_id, contact_id),
  CONSTRAINT journey_contacts_journey_id_fkey FOREIGN KEY (journey_id) REFERENCES public.journeys(id),
  CONSTRAINT journey_contacts_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES public.contacts(id)
);
CREATE TABLE public.location_points (
  id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  journey_id uuid NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  accuracy real,
  speed real,
  recorded_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT location_points_pkey PRIMARY KEY (id),
  CONSTRAINT location_points_journey_id_fkey FOREIGN KEY (journey_id) REFERENCES public.journeys(id)
);
CREATE TABLE public.watch_links (
  token text NOT NULL,
  journey_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  revoked_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT watch_links_pkey PRIMARY KEY (token),
  CONSTRAINT watch_links_journey_id_fkey FOREIGN KEY (journey_id) REFERENCES public.journeys(id),
  CONSTRAINT watch_links_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.sos_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  journey_id uuid,
  lat double precision,
  lng double precision,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT sos_events_pkey PRIMARY KEY (id),
  CONSTRAINT sos_events_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id),
  CONSTRAINT sos_events_journey_id_fkey FOREIGN KEY (journey_id) REFERENCES public.journeys(id)
);
CREATE TABLE public.safety_timers (
  owner_id uuid NOT NULL,
  ends_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT safety_timers_pkey PRIMARY KEY (owner_id),
  CONSTRAINT safety_timers_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.devices (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform = ANY (ARRAY['ios'::text, 'android'::text, 'web'::text])),
  push_token text NOT NULL UNIQUE,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT devices_pkey PRIMARY KEY (id),
  CONSTRAINT devices_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.saved_places (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'other'::text CHECK (kind = ANY (ARRAY['home'::text, 'work'::text, 'other'::text])),
  label text NOT NULL CHECK (char_length(label) >= 1 AND char_length(label) <= 60),
  name text NOT NULL CHECK (char_length(name) >= 1 AND char_length(name) <= 160),
  address text NOT NULL DEFAULT ''::text,
  lat double precision NOT NULL CHECK (lat >= '-90'::integer::double precision AND lat <= 90::double precision),
  lng double precision NOT NULL CHECK (lng >= '-180'::integer::double precision AND lng <= 180::double precision),
  google_place_id text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT saved_places_pkey PRIMARY KEY (id),
  CONSTRAINT saved_places_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.notifications (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT ''::text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT notifications_pkey PRIMARY KEY (id),
  CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.recent_places (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  google_place_id text,
  name text NOT NULL CHECK (char_length(name) >= 1 AND char_length(name) <= 160),
  address text NOT NULL DEFAULT ''::text,
  lat double precision NOT NULL CHECK (lat >= '-90'::integer::double precision AND lat <= 90::double precision),
  lng double precision NOT NULL CHECK (lng >= '-180'::integer::double precision AND lng <= 180::double precision),
  use_count integer NOT NULL DEFAULT 1,
  last_used_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT recent_places_pkey PRIMARY KEY (id),
  CONSTRAINT recent_places_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.subscriptions (
  user_id uuid NOT NULL,
  status text NOT NULL CHECK (status = ANY (ARRAY['active'::text, 'past_due'::text, 'on_hold'::text, 'cancelled'::text, 'expired'::text, 'failed'::text])),
  interval_months integer CHECK (interval_months = ANY (ARRAY[1, 6, 12])),
  dodo_subscription_id text UNIQUE,
  dodo_customer_id text,
  current_period_end timestamp with time zone,
  last_event_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  plan_key text CHECK (plan_key = ANY (ARRAY['monthly'::text, 'sixMonths'::text, 'yearly'::text, 'familyYearly'::text])),
  payment_mode text CHECK (payment_mode = ANY (ARRAY['test'::text, 'live'::text])),
  CONSTRAINT subscriptions_pkey PRIMARY KEY (user_id),
  CONSTRAINT subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.billing_checkouts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  email text NOT NULL,
  plan_key text NOT NULL,
  dodo_session_id text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT billing_checkouts_pkey PRIMARY KEY (id),
  CONSTRAINT billing_checkouts_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.billing_tickets (
  token_hash text NOT NULL,
  user_id uuid NOT NULL,
  email text NOT NULL,
  plan_key text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT billing_tickets_pkey PRIMARY KEY (token_hash),
  CONSTRAINT billing_tickets_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.households (
  owner_id uuid NOT NULL,
  name text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT households_pkey PRIMARY KEY (owner_id),
  CONSTRAINT households_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id)
);
CREATE TABLE public.household_members (
  owner_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  CONSTRAINT household_members_pkey PRIMARY KEY (owner_id, contact_id),
  CONSTRAINT household_members_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.households(owner_id),
  CONSTRAINT household_members_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES public.contacts(id)
);
CREATE TABLE public.family_members (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  email text NOT NULL,
  member_user_id uuid,
  status text NOT NULL DEFAULT 'invited'::text CHECK (status = ANY (ARRAY['invited'::text, 'accepted'::text, 'declined'::text, 'cancelled'::text])),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  accepted_at timestamp with time zone,
  CONSTRAINT family_members_pkey PRIMARY KEY (id),
  CONSTRAINT family_members_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id),
  CONSTRAINT family_members_member_user_id_fkey FOREIGN KEY (member_user_id) REFERENCES auth.users(id)
);
CREATE TABLE public.api_cache (
  key text NOT NULL,
  value jsonb NOT NULL,
  fetched_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT api_cache_pkey PRIMARY KEY (key)
);
CREATE TABLE public.coupons (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{3,16}$'::text),
  title text NOT NULL,
  percent_off integer NOT NULL CHECK (percent_off >= 1 AND percent_off <= 90),
  starts_at timestamp with time zone NOT NULL,
  ends_at timestamp with time zone NOT NULL,
  dodo_discount_id text,
  active boolean NOT NULL DEFAULT true,
  payment_mode text CHECK (payment_mode = ANY (ARRAY['test'::text, 'live'::text])),
  created_by uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT coupons_pkey PRIMARY KEY (id),
  CONSTRAINT coupons_created_by_fkey FOREIGN KEY (created_by) REFERENCES auth.users(id)
);
-- One row. live_payments: true = real money, false = Dodo test mode. Server only (RLS on, no policies, no grants).
CREATE TABLE public.system_setting (
  id boolean NOT NULL DEFAULT true CHECK (id),
  live_payments boolean NOT NULL DEFAULT false,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT system_setting_pkey PRIMARY KEY (id),
  CONSTRAINT system_setting_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES auth.users(id)
);
