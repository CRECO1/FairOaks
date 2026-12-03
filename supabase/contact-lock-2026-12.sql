-- 2026-12-03 (Zack):
--  1. A contact on one of the broker's private deals is hidden (with its emails, notes, tasks and calls) from anyone who is
--     not on one of that contact's deals and is not its owner or backup.
--  2. A profile flagged own_deals_only (Brian) sees only deals it owns or is added to, even as an admin.
-- Rollback: drop the contact_lock_hide policies; update crm_profiles set own_deals_only = false.

alter table public.crm_profiles add column if not exists own_deals_only boolean not null default false;

create table if not exists public.crm_contact_lock_exceptions (
  client_id uuid not null references public.crm_clients(id) on delete cascade,
  user_id   uuid not null references public.crm_profiles(id) on delete cascade,
  primary key (client_id, user_id)
);
alter table public.crm_contact_lock_exceptions enable row level security;   -- no policies: server and SQL only

create or replace function public.crm_locked_contacts(p_user uuid) returns uuid[]
language sql stable security definer set search_path to 'public' as $$
  select coalesce(array_agg(distinct d.client_id), '{}'::uuid[])
  from crm_deals d
  join crm_profiles b on b.id = d.agent_id and b.role = 'super_admin'
  where d.client_id is not null and d.is_restricted
    and not exists (select 1 from crm_profiles me where me.id = p_user and me.role = 'super_admin')
    and not exists (select 1 from crm_deals o where o.client_id = d.client_id and (o.agent_id = p_user or p_user = any(coalesce(o.assigned_agent_ids, '{}'::uuid[]))))
    and not exists (select 1 from crm_clients c where c.id = d.client_id and (c.agent_id = p_user or p_user = any(coalesce(c.assigned_agent_ids, '{}'::uuid[]))))
    and not exists (select 1 from crm_contact_lock_exceptions e where e.client_id = d.client_id and e.user_id = p_user)
$$;
revoke all on function public.crm_locked_contacts(uuid) from public, anon, authenticated;
grant execute on function public.crm_locked_contacts(uuid) to service_role;

create or replace function public.crm_my_locked_contacts() returns uuid[]
language sql stable security definer set search_path to 'public' as $$ select public.crm_locked_contacts(auth.uid()) $$;
revoke all on function public.crm_my_locked_contacts() from public, anon;
grant execute on function public.crm_my_locked_contacts() to authenticated, service_role;

drop policy if exists contact_lock_hide on public.crm_clients;
create policy contact_lock_hide on public.crm_clients as restrictive for all to authenticated
  using (id <> all ((select public.crm_my_locked_contacts())::uuid[])) with check (true);
drop policy if exists contact_lock_hide on public.crm_deal_emails;
create policy contact_lock_hide on public.crm_deal_emails as restrictive for all to authenticated
  using (client_id is null or client_id <> all ((select public.crm_my_locked_contacts())::uuid[])) with check (true);
drop policy if exists contact_lock_hide on public.crm_activity;
create policy contact_lock_hide on public.crm_activity as restrictive for all to authenticated
  using (client_id is null or client_id <> all ((select public.crm_my_locked_contacts())::uuid[])) with check (true);
drop policy if exists contact_lock_hide on public.crm_client_activities;
create policy contact_lock_hide on public.crm_client_activities as restrictive for all to authenticated
  using (client_id is null or client_id <> all ((select public.crm_my_locked_contacts())::uuid[])) with check (true);
drop policy if exists contact_lock_hide on public.crm_call_log;
create policy contact_lock_hide on public.crm_call_log as restrictive for all to authenticated
  using (contact_id is null or contact_id <> all ((select public.crm_my_locked_contacts())::uuid[])) with check (true);
-- A task that is the person's own (assigned, owned or created) stays theirs.
drop policy if exists contact_lock_hide on public.crm_tasks;
create policy contact_lock_hide on public.crm_tasks as restrictive for all to authenticated
  using (client_id is null or client_id <> all ((select public.crm_my_locked_contacts())::uuid[])
         or assigned_to = (select auth.uid()) or agent_id = (select auth.uid()) or created_by = (select auth.uid())) with check (true);

-- own_deals_only
create or replace function public.crm_own_deals_only() returns boolean
language sql stable security definer set search_path to 'public' as $$
  select coalesce((select own_deals_only from crm_profiles where id = auth.uid()), false)
$$;

create or replace function public.crm_deal_visible(restricted boolean, owner uuid, assigned uuid[]) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select public.crm_is_super_admin()
      or owner = auth.uid()
      or auth.uid() = any (coalesce(assigned, '{}'::uuid[]))
      or (not coalesce(restricted, false) and not public.crm_own_deals_only());
$$;

create or replace function public.crm_deal_id_visible(p_deal uuid) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select p_deal is null or not exists (
    select 1 from public.crm_deals d
    where d.id = p_deal and not public.crm_deal_visible(d.is_restricted, d.agent_id, d.assigned_agent_ids));
$$;

create or replace function public.crm_drive_can(p_uid uuid, p_bu text, p_vis text, p_shared uuid[], p_owner uuid, p_deal uuid) returns boolean
language plpgsql stable security definer set search_path to 'public' as $$
declare
  pr record;
  d  record;
begin
  select role, business_unit, own_deals_only into pr from public.crm_profiles where id = p_uid;
  if not found then return false; end if;
  if pr.role = 'super_admin' then return true; end if;
  if pr.business_unit is distinct from p_bu then return false; end if;
  if p_vis = 'private' and not (p_owner = p_uid or p_uid = any (coalesce(p_shared, '{}'::uuid[]))) then return false; end if;
  if p_deal is not null then
    select agent_id, assigned_agent_ids, is_restricted into d from public.crm_deals where id = p_deal;
    if not found then return p_owner = p_uid; end if;
    if coalesce(d.is_restricted, false)
       and not (d.agent_id = p_uid or p_uid = any (coalesce(d.assigned_agent_ids, '{}'::uuid[]))) then
      return false;
    end if;
    if pr.role = 'admin' and not pr.own_deals_only then return true; end if;
    return d.agent_id = p_uid or p_uid = any (coalesce(d.assigned_agent_ids, '{}'::uuid[]));
  end if;
  return true;
end $$;

-- only the broker may change the flag
create or replace function public.crm_guard_own_deals_only() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if auth.uid() is null or public.crm_is_super_admin() then return new; end if;
  if tg_op = 'INSERT' then new.own_deals_only := false;
  elsif new.own_deals_only is distinct from old.own_deals_only then raise exception 'Only a super admin can change deal visibility';
  end if;
  return new;
end $$;
drop trigger if exists crm_guard_own_deals_only on public.crm_profiles;
create trigger crm_guard_own_deals_only before insert or update on public.crm_profiles
  for each row execute function public.crm_guard_own_deals_only();

update public.crm_profiles set own_deals_only = true where email = 'brian@crecotx.com';
-- Brian keeps Andre Erving (3 of Brian's own notes are on that card).
insert into public.crm_contact_lock_exceptions (client_id, user_id)
  select distinct d.client_id, p.id from public.crm_deals d, public.crm_profiles p
  where p.email = 'brian@crecotx.com' and d.client = 'Andre Erving' and d.is_restricted and d.client_id is not null
  on conflict do nothing;
