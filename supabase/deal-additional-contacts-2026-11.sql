-- More than one person on a deal. crm_deals.client_id stays the main (Linked) contact; these are the others
-- (e.g. a second decision maker at the same company). Additive, defaults to empty, safe to run twice.
alter table public.crm_deals add column if not exists additional_contact_ids uuid[] not null default '{}'::uuid[];
create index if not exists idx_crm_deals_additional_contacts on public.crm_deals using gin (additional_contact_ids);
