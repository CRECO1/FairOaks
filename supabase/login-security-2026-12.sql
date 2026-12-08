-- Sign-in record (2026-12): one row per sign-in to the CRM, and the two small functions the server needs to keep it.
--
-- WHY. The owner had no record of who signed in, when, or on what, and no way to sign another person out. "Last login" on the
-- team screen is only the last time a password was typed. A password alone opens the CRM, so a sign-in on a device a login has
-- never used, or a sign-in made by a script instead of the CRM's own sign-in screen, should be seen.
--
-- WHAT THIS FILE ADDS. Nothing is removed and no existing table, row, rule or trigger is changed.
--
--   1. One new table:  crm_login_sessions
--      One row per sign-in: whose login, when it began, what kind of device ("Chrome on Mac"), whether this login had used that
--      browser before, when the CRM was last open on it, when it ended, and whether a notice was (or would have been) sent.
--      It holds NO password, NO token, NO internet address and no location. The device is remembered as a scrambled value of a
--      private cookie, which is useless to anyone who reads the table.
--      Server-only: row level security on, no policies. A browser, signed in or not, can do nothing with it.
--
--   2. crm_auth_sessions()
--      Reads the sign-in system's own list of open sign-ins (whose, when it began, when it was last used, what program made it).
--      The server cannot read that list any other way. It returns no token and no address.
--
--   3. crm_end_login_sessions(login)
--      Ends every open sign-in of ONE login, which is what "Sign out everywhere" on another person needs. It does exactly what
--      the sign-in system does itself when a person presses Sign out everywhere. It changes no password and deletes no login.
--
--   Both functions can be run by the server's service key only. A browser cannot call them.
--
--   4. Every sign-in that is open at the moment this file runs is written to the record as "already signed in". Those are
--      learned without a word: nobody gets a "new device" notice for the phone or computer they are using today.
--
-- SAFE WITH THE CODE THAT IS LIVE. The CRM's check-in and its 10-minute sign-in watch look for this table and these functions
-- and do nothing until they exist. Running this file is what switches the record on. Nobody is signed out by it.
--
-- THE FILE CHECKS ITSELF. Everything runs in one transaction. Before it commits it proves: the table and both functions are in
-- place; a browser (signed in or not) can do nothing with any of the three; the server can; the sign-in system's list reads back
-- complete; and not one existing sign-in was added, changed or ended by running this. If any check fails the whole file is rolled
-- back and the database is exactly as it was.
--
-- Safe to run twice. To undo it, see the end of this file.

begin;

-- How many sign-ins are open right now. Checked again at the end: this file must not end or add one.
create temporary table _login_security_before on commit drop as
  select count(*)::int as sessions, coalesce(max(updated_at), 'epoch'::timestamptz) as newest from auth.sessions;

-- ── 1. The record ────────────────────────────────────────────────────────────
create table if not exists public.crm_login_sessions (
  session_id     uuid primary key,              -- the sign-in system's own id for this sign-in
  user_id        uuid not null,                 -- whose login (kept even if the login is later deleted, so the history stays)
  signed_in_at   timestamptz not null,
  baseline       boolean not null default false, -- already signed in when recording began: never a notice
  program_label  text,                          -- what made the sign-in, as the sign-in system saw it ("Chrome on Mac", "A program (node)")
  device_key     text,                          -- scrambled private device cookie; empty until the CRM itself opens on this sign-in
  device_label   text,                          -- "Chrome on Mac", from the browser that opened the CRM
  checked_in_at  timestamptz,                   -- the first time the CRM opened on this sign-in
  last_seen_at   timestamptz,                   -- the last time the CRM said "still open"
  new_device     boolean,                       -- this login had not opened the CRM in this browser before
  ended_at       timestamptz,                   -- when the watch first found the sign-in gone (signed out, or ended by the owner)
  notice         text,                          -- 'new_device' or 'outside_crm' when this sign-in is worth telling someone about
  notice_at      timestamptz,
  notified_at    timestamptz,                   -- when the emails went out (stays empty while the emails are switched off)
  created_at     timestamptz not null default now(),
  constraint crm_login_sessions_notice_ck check (notice is null or notice in ('new_device', 'outside_crm'))
);
create index if not exists crm_login_sessions_user_idx   on public.crm_login_sessions (user_id, signed_in_at desc);
create index if not exists crm_login_sessions_device_idx on public.crm_login_sessions (user_id, device_key) where device_key is not null;
create index if not exists crm_login_sessions_open_idx   on public.crm_login_sessions (signed_in_at) where ended_at is null;

alter table public.crm_login_sessions enable row level security;   -- and no policies: the server's service key only
revoke all on table public.crm_login_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.crm_login_sessions to service_role;

-- ── 2. The sign-in system's list of open sign-ins ────────────────────────────
create or replace function public.crm_auth_sessions()
returns table (session_id uuid, user_id uuid, created_at timestamptz, last_used_at timestamptz, user_agent text)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id,
         s.user_id,
         s.created_at,
         greatest(s.created_at, coalesce(s.updated_at, s.created_at), coalesce(s.refreshed_at at time zone 'UTC', s.created_at)),
         s.user_agent
  from auth.sessions s
  where s.not_after is null or s.not_after > now()
$$;
revoke all on function public.crm_auth_sessions() from public, anon, authenticated;
grant execute on function public.crm_auth_sessions() to service_role;

-- ── 3. End every open sign-in of one login ───────────────────────────────────
create or replace function public.crm_end_login_sessions(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if p_user is null then
    raise exception 'crm_end_login_sessions: a login is required';
  end if;
  delete from auth.sessions where user_id = p_user;   -- its refresh tokens go with it, as when the person signs out everywhere
  get diagnostics n = row_count;
  update public.crm_login_sessions set ended_at = now() where user_id = p_user and ended_at is null;
  return n;
end
$$;
revoke all on function public.crm_end_login_sessions(uuid) from public, anon, authenticated;
grant execute on function public.crm_end_login_sessions(uuid) to service_role;

-- ── 4. Everyone signed in right now is "already signed in" ───────────────────
-- Only on the first run (an empty record). A second run must not relabel sign-ins made since as "already signed in".
create temporary table _login_security_first on commit drop as
  select not exists (select 1 from public.crm_login_sessions) as first_run;

insert into public.crm_login_sessions (session_id, user_id, signed_in_at, baseline)
select s.id, s.user_id, s.created_at, true
from auth.sessions s
where (select first_run from _login_security_first)
on conflict (session_id) do nothing;

-- ── The checks. Any failure rolls the whole file back. ───────────────────────
do $$
declare
  before_n   int;
  after_n    int;
  listed_n   int;
  recorded_n int;
  bad        text;
  r          text;
  p          text;
begin
  -- The sign-in system's own table is as it was: this file added, changed and ended nothing.
  select sessions into before_n from _login_security_before;
  select count(*) into after_n from auth.sessions;
  if after_n <> before_n then
    raise exception 'CHECK FAILED: open sign-ins went from % to % while this file ran', before_n, after_n;
  end if;

  -- The column this file reads as "last used" is the kind it expects (a time without a zone, kept in UTC).
  select data_type into bad from information_schema.columns where table_schema = 'auth' and table_name = 'sessions' and column_name = 'refreshed_at';
  if bad is distinct from 'timestamp without time zone' then
    raise exception 'CHECK FAILED: auth.sessions.refreshed_at is "%", not the kind this file expects', coalesce(bad, 'missing');
  end if;

  -- The table: there, locked, no policies.
  if not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relname = 'crm_login_sessions' and c.relrowsecurity) then
    raise exception 'CHECK FAILED: crm_login_sessions is missing or row level security is off';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'crm_login_sessions') then
    raise exception 'CHECK FAILED: crm_login_sessions has a policy; it must have none';
  end if;

  -- A browser can do nothing with the table or either function. The server can.
  foreach r in array array['anon', 'authenticated'] loop
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.crm_login_sessions', p) then
        raise exception 'CHECK FAILED: % can % crm_login_sessions', r, p;
      end if;
    end loop;
    if has_function_privilege(r, 'public.crm_auth_sessions()', 'EXECUTE') then
      raise exception 'CHECK FAILED: % can run crm_auth_sessions()', r;
    end if;
    if has_function_privilege(r, 'public.crm_end_login_sessions(uuid)', 'EXECUTE') then
      raise exception 'CHECK FAILED: % can run crm_end_login_sessions()', r;
    end if;
  end loop;
  foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
    if not has_table_privilege('service_role', 'public.crm_login_sessions', p) then
      raise exception 'CHECK FAILED: the server cannot % crm_login_sessions', p;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.crm_auth_sessions()', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.crm_end_login_sessions(uuid)', 'EXECUTE') then
    raise exception 'CHECK FAILED: the server cannot run the two functions';
  end if;

  -- Both functions run with their owner's rights and a fixed search path, and their owner can do what they need.
  select string_agg(p2.proname, ', ') into bad
  from pg_proc p2 join pg_namespace n on n.oid = p2.pronamespace
  where n.nspname = 'public' and p2.proname in ('crm_auth_sessions', 'crm_end_login_sessions')
    and (not p2.prosecdef or p2.proconfig is null or not ('search_path=""' = any (p2.proconfig) or 'search_path=' = any (p2.proconfig)));
  if bad is not null then
    raise exception 'CHECK FAILED: % is not a definer function with a fixed search path', bad;
  end if;
  if not has_table_privilege(current_user, 'auth.sessions', 'SELECT') or not has_table_privilege(current_user, 'auth.sessions', 'DELETE') then
    raise exception 'CHECK FAILED: % (the owner of the two functions) cannot read or end sign-ins', current_user;
  end if;

  -- The list reads back complete, and every open sign-in is in the record.
  select count(*) into listed_n from public.crm_auth_sessions();
  select count(*) into after_n from auth.sessions s where s.not_after is null or s.not_after > now();
  if listed_n <> after_n then
    raise exception 'CHECK FAILED: crm_auth_sessions() lists % of % open sign-ins', listed_n, after_n;
  end if;
  if (select first_run from _login_security_first) then
    select count(*) into recorded_n from auth.sessions s
    where not exists (select 1 from public.crm_login_sessions l where l.session_id = s.id and l.baseline and l.user_id = s.user_id);
    if recorded_n > 0 then
      raise exception 'CHECK FAILED: % open sign-ins were not written to the record as already signed in', recorded_n;
    end if;
    if (select count(*) from public.crm_login_sessions) <> before_n then
      raise exception 'CHECK FAILED: the record holds % rows for % open sign-ins', (select count(*) from public.crm_login_sessions), before_n;
    end if;
  end if;

  raise notice 'login-security-2026-12: ok. % open sign-ins, % in the record (% marked already signed in).',
    before_n, (select count(*) from public.crm_login_sessions), (select count(*) from public.crm_login_sessions where baseline);
end
$$;

commit;

-- Tell the API layer about the new table and functions straight away (it also notices by itself).
notify pgrst, 'reload schema';

-- ── To undo ──────────────────────────────────────────────────────────────────
-- The CRM goes back to recording nothing, quietly; nobody is signed out. The sign-in history in the table is lost.
--
--   begin;
--   drop function if exists public.crm_end_login_sessions(uuid);
--   drop function if exists public.crm_auth_sessions();
--   drop table if exists public.crm_login_sessions;
--   commit;
