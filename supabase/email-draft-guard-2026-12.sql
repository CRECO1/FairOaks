-- Email draft guard: a version number on every draft, and a record of which draft versions were sent.
--
-- WHY. Draft saves were blind: the last save won. A second open copy of a draft (another window, the phone, a script) could
-- overwrite newer text, and a copy of a draft that had ALREADY BEEN SENT could be sent again or saved back into Drafts.
-- That is how one email went to a client twice on 2026-11-24.
--
-- WHAT THIS FILE ADDS. Nothing is removed and no existing value is changed.
--
--   1. One new column on crm_email_drafts:  rev  (a whole number).
--      The database itself gives a draft a new, higher number on EVERY save, whoever saves it: the CRM screens, the CRM's own
--      automatic drafts, the contact merge, a script. The numbers come from one counter and are never used twice. A screen
--      that wants to save says "I started from version 41"; if the draft is now at 43, it is told so instead of overwriting.
--
--   2. One new small table:  crm_email_draft_sent
--      "version 43 of this draft was sent at 6:11 PM" (or handed to Send later). A stale copy of that draft is then told
--      "already sent" and cannot be sent again or saved back. It holds no email text: only whose draft, the draft's name,
--      the version number, when, and how. Like the drafts table it is server-only: a browser can do nothing with it.
--
-- SAFE WITH THE CODE THAT IS LIVE TODAY. The current screens and jobs never mention the new column or table, so they keep
-- working exactly as before, and so does a browser tab that has not been reloaded. The contact merge moves drafts by
-- updating them, which simply gives them a new version number. The nightly backup picks up the new column and table by itself.
--
-- THE FILE CHECKS ITSELF. Everything runs in one transaction. Before it commits it proves: the same drafts are there, with
-- every existing value identical; every draft has its own version number; the counter and the trigger are in place; the
-- server can use them; and a browser (signed in or not) can do nothing with the new table or the counter. If any check
-- fails, the whole file is rolled back and the database is exactly as it was.
--
-- Safe to run twice. To undo it, see the end of this file.

begin;

-- A picture of the drafts as they are now, to compare with at the end. (On a second run the sent-versions table already
-- exists and may hold rows: they are counted too, and must still all be there.)
create temp table _draft_guard_before (n bigint, h text, sent_n bigint) on commit drop;
do $before$
declare
  v_sent bigint := 0;
begin
  if to_regclass('public.crm_email_draft_sent') is not null then
    execute 'select count(*) from public.crm_email_draft_sent' into v_sent;
  end if;
  insert into _draft_guard_before
    select count(*)::bigint,
           coalesce(md5(string_agg(md5(row(user_id, draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at)::text), '' order by user_id, draft_key)), ''),
           v_sent
      from public.crm_email_drafts;
end
$before$;

-- ── 1. The version number ──────────────────────────────────────────────────────────────────────────────────────────────
create sequence if not exists public.crm_email_drafts_rev_seq as bigint;

-- Every draft that exists today gets its own number here; from now on the trigger below sets it on every save.
alter table public.crm_email_drafts
  add column if not exists rev bigint not null default nextval('public.crm_email_drafts_rev_seq');

alter sequence public.crm_email_drafts_rev_seq owned by public.crm_email_drafts.rev;

comment on column public.crm_email_drafts.rev is
  'Version of this draft. Set by the database on every insert and update (trigger crm_email_drafts_rev), from one counter, never reused. A save or a send names the version it started from.';

-- Whatever value a writer supplies is ignored: the database always assigns the next number.
create or replace function public.crm_email_drafts_set_rev() returns trigger
  language plpgsql
  set search_path = public
as $fn$
begin
  new.rev := nextval('public.crm_email_drafts_rev_seq');
  return new;
end
$fn$;

drop trigger if exists crm_email_drafts_rev on public.crm_email_drafts;
create trigger crm_email_drafts_rev
  before insert or update on public.crm_email_drafts
  for each row execute function public.crm_email_drafts_set_rev();

-- The counter is for the server only.
revoke all on sequence public.crm_email_drafts_rev_seq from public, anon, authenticated;
grant usage, select on sequence public.crm_email_drafts_rev_seq to service_role;

-- ── 2. Which versions were sent ────────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.crm_email_draft_sent (
  user_id   uuid        not null references public.crm_profiles(id) on delete cascade,
  draft_key text        not null,
  rev       bigint      not null,
  sent_at   timestamptz not null default now(),
  -- sending   = handed to Gmail, answer not in yet (if it stays this way the outcome is unknown: "check your Sent folder")
  -- sent      = Gmail accepted it
  -- scheduled = handed to Send later
  how       text        not null default 'sent' check (how in ('sending', 'sent', 'scheduled')),
  primary key (user_id, draft_key, rev)
);

comment on table public.crm_email_draft_sent is
  'Which version of which email draft was sent or scheduled, and when. No email text. Server-only (RLS on, no policies). Rows older than 90 days are removed by the app.';

alter table public.crm_email_draft_sent enable row level security;
revoke all on public.crm_email_draft_sent from public, anon, authenticated;
grant select, insert, update, delete on public.crm_email_draft_sent to service_role;

-- ── 3. Checks. Any failure rolls the whole file back. ──────────────────────────────────────────────────────────────────
do $check$
declare
  b record;
  a record;
  v_bad text;
begin
  -- The same drafts, with every existing value identical.
  select * into b from _draft_guard_before;
  select count(*)::bigint as n,
         coalesce(md5(string_agg(md5(row(user_id, draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at)::text), '' order by user_id, draft_key)), '') as h
    into a from public.crm_email_drafts;
  if a.n <> b.n then raise exception 'draft guard: the number of drafts changed (% before, % after)', b.n, a.n; end if;
  if a.h <> b.h then raise exception 'draft guard: an existing draft value changed'; end if;

  -- Every draft has its own version number, and the counter is already past all of them.
  if exists (select 1 from public.crm_email_drafts where rev is null) then raise exception 'draft guard: a draft has no version number'; end if;
  if (select count(*) from public.crm_email_drafts) <> (select count(distinct rev) from public.crm_email_drafts) then raise exception 'draft guard: two drafts share a version number'; end if;
  if coalesce((select max(rev) from public.crm_email_drafts), 0) > coalesce((select last_value from public.crm_email_drafts_rev_seq), 0) then raise exception 'draft guard: the counter is behind an existing version number'; end if;

  -- The trigger is there, switched on, fires before every insert and update of a row, and runs our function.
  if not exists (
    select 1 from pg_trigger t
     where t.tgrelid = 'public.crm_email_drafts'::regclass and t.tgname = 'crm_email_drafts_rev' and not t.tgisinternal
       and t.tgenabled = 'O' and t.tgfoid = 'public.crm_email_drafts_set_rev()'::regprocedure
       and (t.tgtype & 1) = 1      -- for each row
       and (t.tgtype & 2) = 2      -- before
       and (t.tgtype & 4) = 4      -- insert
       and (t.tgtype & 16) = 16    -- update
       and t.tgattr = ''::int2vector   -- any column, not just some
       and t.tgqual is null            -- no "only when ..." condition
  ) then raise exception 'draft guard: the version trigger is missing or not set up as expected'; end if;
  -- It is the only trigger on the drafts table, so nothing can change the number after it.
  select string_agg(t.tgname, ', ') into v_bad from pg_trigger t
   where t.tgrelid = 'public.crm_email_drafts'::regclass and not t.tgisinternal and t.tgname <> 'crm_email_drafts_rev';
  if v_bad is not null then raise exception 'draft guard: the drafts table has another trigger: %', v_bad; end if;

  -- The counter belongs to the column (it goes away with it, and only with it).
  if pg_get_serial_sequence('public.crm_email_drafts', 'rev') is distinct from 'public.crm_email_drafts_rev_seq' then raise exception 'draft guard: the counter is not tied to the rev column'; end if;

  -- The server can use the counter and the new table. Without this every draft save would fail.
  if not has_sequence_privilege('service_role', 'public.crm_email_drafts_rev_seq', 'USAGE') then raise exception 'draft guard: the server cannot use the counter'; end if;
  if not (has_table_privilege('service_role', 'public.crm_email_draft_sent', 'SELECT') and has_table_privilege('service_role', 'public.crm_email_draft_sent', 'INSERT')
      and has_table_privilege('service_role', 'public.crm_email_draft_sent', 'UPDATE') and has_table_privilege('service_role', 'public.crm_email_draft_sent', 'DELETE')) then
    raise exception 'draft guard: the server cannot use the sent-versions table';
  end if;
  if not (has_table_privilege('service_role', 'public.crm_email_drafts', 'SELECT') and has_table_privilege('service_role', 'public.crm_email_drafts', 'INSERT')
      and has_table_privilege('service_role', 'public.crm_email_drafts', 'UPDATE') and has_table_privilege('service_role', 'public.crm_email_drafts', 'DELETE')) then
    raise exception 'draft guard: the server lost access to the drafts table';
  end if;

  -- A browser (signed in or not) can do nothing with the drafts, the sent-versions table or the counter.
  select string_agg(r || ' ' || p || ' on ' || t, ', ') into v_bad
    from unnest(array['anon', 'authenticated']) r,
         unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p,
         unnest(array['public.crm_email_drafts', 'public.crm_email_draft_sent']) t
   where has_table_privilege(r, t, p);
  if v_bad is not null then raise exception 'draft guard: a browser role holds a privilege it must not: %', v_bad; end if;
  select string_agg(r || ' ' || p, ', ') into v_bad
    from unnest(array['anon', 'authenticated']) r, unnest(array['USAGE', 'SELECT', 'UPDATE']) p
   where has_sequence_privilege(r, 'public.crm_email_drafts_rev_seq', p);
  if v_bad is not null then raise exception 'draft guard: a browser role can use the counter: %', v_bad; end if;

  -- Row level security is on for both tables, with no policies (so only the server gets in).
  if exists (select 1 from pg_class c where c.oid in ('public.crm_email_drafts'::regclass, 'public.crm_email_draft_sent'::regclass) and not c.relrowsecurity) then
    raise exception 'draft guard: row level security is off on a drafts table';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'crm_email_draft_sent') then raise exception 'draft guard: the sent-versions table has a policy'; end if;

  -- The sent-versions table holds what it held before (nothing, on the first run), and has exactly the columns and the
  -- "one row per person, draft and version" rule written above.
  if (select count(*) from public.crm_email_draft_sent) <> b.sent_n then raise exception 'draft guard: the sent-versions table changed (% rows before)', b.sent_n; end if;
  if (select string_agg(att.attname, ',' order by k.o)
        from pg_index i, unnest(i.indkey) with ordinality k(n, o), pg_attribute att
       where i.indrelid = 'public.crm_email_draft_sent'::regclass and i.indisprimary and att.attrelid = i.indrelid and att.attnum = k.n)
     is distinct from 'user_id,draft_key,rev' then
    raise exception 'draft guard: the sent-versions table does not have the expected key';
  end if;
  if (select string_agg(column_name || ':' || data_type, ',' order by ordinal_position) from information_schema.columns
       where table_schema = 'public' and table_name = 'crm_email_draft_sent')
     is distinct from 'user_id:uuid,draft_key:text,rev:bigint,sent_at:timestamp with time zone,how:text' then
    raise exception 'draft guard: the sent-versions table does not have the expected columns';
  end if;
end
$check$;

commit;

notify pgrst, 'reload schema';

-- ── To undo ────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- First put the CRM back on code that does not use the version number (the code live before the "draft guard" deploy).
-- Then run the five lines below. No draft is lost: only the version numbers and the list of sent versions go.
--
--   begin;
--   drop trigger if exists crm_email_drafts_rev on public.crm_email_drafts;
--   drop function if exists public.crm_email_drafts_set_rev();
--   alter table public.crm_email_drafts drop column if exists rev;      -- the counter goes with the column
--   drop table if exists public.crm_email_draft_sent;
--   commit;
--   notify pgrst, 'reload schema';
