-- Mail on the broker's addresses stays with the people on it, from 2026-12-03 18:59:08+00 on. Older rows are left as they were
-- (decided by Zack: nothing teammates could already read disappears).
-- "On it" = in From/To/Cc/Bcc, or the mailbox it was filed from. The super_admin sees everything.
-- Undo: drop the three broker_mail_* policies on public.crm_deal_emails.
alter table public.crm_deal_emails add column if not exists mailbox_email text;

-- One regex matching any of these people's addresses (profile + connected Gmail + p_extra).
create or replace function public.crm_mail_re(p_users uuid[], p_extra text[] default '{}') returns text
language sql stable security definer set search_path = public as $$
  select '(^|[^a-z0-9._%+-])(' || string_agg(regexp_replace(a, '([.+])', '\\\1', 'g'), '|') || ')($|[^a-z0-9_%+-])'
  from (
    select lower(trim(email)) a from crm_profiles where id = any(p_users)
    union select lower(trim(gmail_email)) from gmail_connections where user_id = any(p_users)
    union select lower(x) from unnest(p_extra) x
  ) s where coalesce(a, '') <> ''
$$;

-- info@crecotx.com and the Fair Oaks Realty Group login are the broker's alone.
create or replace function public.crm_broker_mail_re() returns text
language sql stable security definer set search_path = public as $$
  select crm_mail_re(array(select id from crm_profiles where role = 'super_admin'), array['info@crecotx.com', 'info@fairoaksrealtygroup.com'])
$$;

create or replace function public.crm_my_mail_re() returns text
language sql stable security definer set search_path = public as $$ select crm_mail_re(array[auth.uid()]) $$;

-- Server routes use the service key and bypass RLS: which of these rows may p_user NOT see?
create or replace function public.crm_hidden_mail(p_user uuid, p_ids uuid[]) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(e.id), '{}') from crm_deal_emails e,
    lateral (select lower(concat_ws(' ', e.from_email, e.to_email, e.cc_emails, e.bcc_emails, e.mailbox_email)) p) h
  where e.id = any(p_ids)
    and not exists (select 1 from crm_profiles where id = p_user and role = 'super_admin')
    and e.created_at >= timestamptz '2026-12-03 18:59:08+00'
    and h.p ~ crm_broker_mail_re()
    and not coalesce(h.p ~ crm_mail_re(array[p_user]), false)
$$;

revoke all on function public.crm_mail_re(uuid[], text[]), public.crm_broker_mail_re(), public.crm_my_mail_re(), public.crm_hidden_mail(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.crm_broker_mail_re(), public.crm_my_mail_re() to authenticated, service_role;
grant execute on function public.crm_mail_re(uuid[], text[]), public.crm_hidden_mail(uuid, uuid[]) to service_role;

do $$
declare cmd text;
  rule text := $r$(
    (select crm_is_super_admin())
    or created_at < timestamptz '2026-12-03 18:59:08+00'
    or lower(concat_ws(' ', from_email, to_email, cc_emails, bcc_emails, mailbox_email)) !~ (select crm_broker_mail_re())
    or coalesce(lower(concat_ws(' ', from_email, to_email, cc_emails, bcc_emails, mailbox_email)) ~ (select crm_my_mail_re()), false)
  )$r$;
begin
  foreach cmd in array array['select', 'update', 'delete'] loop
    execute format('drop policy if exists broker_mail_%s on public.crm_deal_emails', cmd);
    execute format('create policy broker_mail_%s on public.crm_deal_emails as restrictive for %s to authenticated using %s', cmd, cmd, rule);
  end loop;
end $$;
