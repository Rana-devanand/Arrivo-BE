-- WhatsApp updates for trusted contacts (FR-NOT-16).
-- Additive only: adds columns and one index to the contacts table. Run by a person in the SQL editor.
--
-- A contact is switched on only when they themselves message the Arrivo WhatsApp number with their
-- invite code ("JOIN ABCD2345"). That message is their opt-in, and WhatsApp tells us their number,
-- so the number the traveller typed is never trusted or messaged first. "STOP" switches them off.

alter table public.contacts
  add column if not exists whatsapp_id text,
  add column if not exists whatsapp_opted_in_at timestamptz,
  add column if not exists whatsapp_opted_out_at timestamptz;

-- Finds every contact that uses a WhatsApp number when that number sends STOP.
create index if not exists contacts_whatsapp_id_idx
  on public.contacts (whatsapp_id)
  where whatsapp_id is not null;
