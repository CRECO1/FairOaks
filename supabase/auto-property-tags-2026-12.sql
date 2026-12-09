-- Automatic property tags (2026-12-09).
-- A contact gets the property's tag (its street address, same label the tag picker uses) the moment it is tied to that property:
--   1. crm_clients.tagged_listing_ids gains a listing  (#property in a note, a lead import, a call summary, ...)
--   2. a campaign email for a listing is actually sent to the contact (crm_campaign_sends.status = 'sent')
--   3. a deal for a listing is linked to the contact (crm_deals.listing_id + client_id)
-- Only adds, never removes. Skips merged and restricted listings and listings from another workspace.
-- UNDO: drop trigger zz_crm_clients_property_tags on crm_clients; drop trigger crm_property_tag_on_send on crm_campaign_sends;
--       drop trigger crm_property_tag_on_deal on crm_deals; drop function crm_property_tag_label, crm_add_property_tag, crm_property_tags_on_client, crm_property_tag_from_send, crm_property_tag_from_deal.

create or replace function public.crm_property_tag_label(l public.crm_listings) returns text
language sql immutable as $$
  select coalesce(nullif(btrim(split_part(coalesce(l.address, ''), ',', 1)), ''), nullif(btrim(coalesce(l.name, '')), ''))
$$;

-- Add one listing's tag to one contact (no-op when already tagged, case-insensitive).
create or replace function public.crm_add_property_tag(p_client uuid, p_listing uuid) returns void
language plpgsql security definer set search_path = public as $$
declare l public.crm_listings; c public.crm_clients; lab text;
begin
  if p_client is null or p_listing is null then return; end if;
  select * into l from public.crm_listings where id = p_listing;
  if not found or coalesce(l.status, '') = 'merged' or coalesce(l.is_restricted, false) then return; end if;
  select * into c from public.crm_clients where id = p_client;
  if not found or c.business_unit is distinct from l.business_unit then return; end if;
  lab := public.crm_property_tag_label(l);
  if lab is null then return; end if;
  if exists (select 1 from unnest(coalesce(c.tags, '{}')) t where lower(t) = lower(lab)) then return; end if;
  update public.crm_clients set tags = coalesce(tags, '{}') || array[lab] where id = p_client;
end $$;

-- 1. Contact's own tagged_listing_ids (BEFORE: edits the row being saved, no second update).
create or replace function public.crm_property_tags_on_client() returns trigger
language plpgsql security definer set search_path = public as $$
declare lid uuid; l public.crm_listings; lab text;
begin
  if new.tagged_listing_ids is null or array_length(new.tagged_listing_ids, 1) is null then return new; end if;
  if tg_op = 'UPDATE' and new.tagged_listing_ids is not distinct from old.tagged_listing_ids then return new; end if;
  foreach lid in array new.tagged_listing_ids loop
    select * into l from public.crm_listings where id = lid;
    if not found or coalesce(l.status, '') = 'merged' or coalesce(l.is_restricted, false) or l.business_unit is distinct from new.business_unit then continue; end if;
    lab := public.crm_property_tag_label(l);
    if lab is null then continue; end if;
    if not exists (select 1 from unnest(coalesce(new.tags, '{}')) t where lower(t) = lower(lab)) then
      new.tags := coalesce(new.tags, '{}') || array[lab];
    end if;
  end loop;
  return new;
end $$;
drop trigger if exists zz_crm_clients_property_tags on public.crm_clients;
create trigger zz_crm_clients_property_tags before insert or update of tagged_listing_ids on public.crm_clients
  for each row execute function public.crm_property_tags_on_client();

-- 2. A property campaign email really went out.
create or replace function public.crm_property_tag_from_send() returns trigger
language plpgsql security definer set search_path = public as $$
declare lid uuid;
begin
  if new.status is distinct from 'sent' or new.client_id is null then return new; end if;
  select listing_id into lid from public.crm_campaigns where id = new.campaign_id;
  if lid is not null then perform public.crm_add_property_tag(new.client_id, lid); end if;
  return new;
end $$;
drop trigger if exists crm_property_tag_on_send on public.crm_campaign_sends;
create trigger crm_property_tag_on_send after insert or update of status on public.crm_campaign_sends
  for each row execute function public.crm_property_tag_from_send();

-- 3. A deal for a property is tied to a contact.
create or replace function public.crm_property_tag_from_deal() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.listing_id is not null and new.client_id is not null then perform public.crm_add_property_tag(new.client_id, new.listing_id); end if;
  return new;
end $$;
drop trigger if exists crm_property_tag_on_deal on public.crm_deals;
create trigger crm_property_tag_on_deal after insert or update of listing_id, client_id on public.crm_deals
  for each row execute function public.crm_property_tag_from_deal();
