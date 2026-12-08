-- Security basics, database step 2 of 2: a paused or signed-out login is cut off AT ONCE.
-- (Step 1 is login-security-2026-12.sql, the sign-in record. The two do not depend on each other.)
--
-- THE GAP TODAY. A browser's sign-in pass stays good at the database's own door until it runs out, up to an hour, even after
-- the login was paused or its sign-ins were ended ("Sign out everywhere"). The CRM app closes itself within minutes and the
-- server routes refuse at once, but a copied pass could still read the tables directly for the rest of that hour.
--
-- WHAT IS ALREADY THERE (read on live, 2026-12-08, read-only). Since Nov 5 every table a signed-in browser can reach (56
-- tables, plus the live-updates table realtime.messages) carries a rule named "crm_mfa_required", and that rule asks one
-- function: crm_mfa_ok(). Since Nov 9 the function just answers "yes" (that is how the 2-step code was switched off).
--
-- WHAT THIS FILE DOES.
--   1. Gives crm_mfa_ok() a real question again. NOT about 2-step codes (2-step stays off). The question is:
--      "Is the sign-in this pass belongs to still open, and is the login not paused?"
--      No rule on any CRM table is added, changed or removed, so no CRM table is locked even for a moment.
--   2. Puts the same rule on file storage (storage.objects), the one place a sign-in reaches that the Nov 5 rule skipped.
--   3. Adds crm_login_gate_check(), which the 10-minute sign-in watch calls so a broken rule shows up on System health.
--
-- WHO IS CUT OFF WHEN IT RUNS: a pass whose sign-in no longer exists, and a login that is paused. Nobody else. The file proves
-- this before it commits: it tries every open sign-in on the system and stops, changing nothing, if one that should pass does not.
--
-- IF THE SIGN-IN SYSTEM'S OWN TABLES EVER CHANGE under us (a platform update), the rule answers "yes" rather than locking
-- everybody out, and crm_login_gate_check() reports it. A definite "this sign-in is gone" is never turned into a yes.
--
-- NOT COVERED, on purpose: the small helper functions a sign-in may call directly (they answer yes/no questions and lists of
-- ids about the caller, not CRM records), and everything open to the public without a sign-in.
--
-- NOT COVERED, a limit of the live-updates service (tested on the local copy, 2026-12-08): a live document that a cut-off
-- browser ALREADY has open keeps exchanging live typing until that page closes or its pass runs out (up to an hour), because
-- that service checks permission when a document is opened, not for every keystroke. Opening one is refused, and the cut-off
-- pass can no longer read or save any document. The CRM app itself closes a cut-off browser within 5 minutes.
--
-- BEFORE THIS RUNS the CRM code that sends a cut-off browser to the sign-in screen must be live (the database gives such a
-- browser "nothing, no error", which the older code took for a brand-new login and showed as an empty CRM).
-- AFTER IT RUNS ask the sign-in watch (?dry=1) and see  gate: "ok".
--
-- One transaction. Any failed check stops it and nothing is changed. Safe to run twice. Undo at the bottom.

begin;
set local lock_timeout = '4s';   -- never wait in line behind a long-running query; fail and change nothing instead

-- What is true before the change, for the checks at the end.
create temp table _cutoff_before on commit drop as
select
  (select count(*) from pg_policies where schemaname = 'public' and policyname = 'crm_mfa_required') as hooks,
  (select count(*) from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname = 'crm_mfa_required_rt') as rt_hooks,
  (select count(*) from pg_policies where schemaname = 'public') as public_policies,
  (select count(*) from auth.sessions) as sessions;

do $$
begin
  if to_regprocedure('public.crm_mfa_ok()') is null then raise exception 'STOP: crm_mfa_ok() is not there. This file expects the Nov 5 rule to be in place.'; end if;
  if (select hooks from _cutoff_before) = 0 then raise exception 'STOP: no table carries the crm_mfa_required rule. This file expects the Nov 5 rule to be in place.'; end if;
end
$$;

-- ── 1. The question itself ───────────────────────────────────────────────────
-- Is this sign-in still open, for this login, and is the login not paused or deleted? Server only.
create or replace function public.crm_login_live(p_session uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
      from auth.sessions s
      join auth.users u on u.id = s.user_id
     where s.id = p_session
       and s.user_id = p_user
       and (s.not_after is null or s.not_after > now())
       and (u.banned_until is null or u.banned_until <= now())
       and u.deleted_at is null
  )
$$;
revoke all on function public.crm_login_live(uuid, uuid) from public, anon, authenticated;
grant execute on function public.crm_login_live(uuid, uuid) to service_role;

-- ── 2. The function every table rule already asks ────────────────────────────
-- The name is historical (it was the 2-step rule). It now asks crm_login_live() about the pass making the request.
-- If 2-step is ever switched back on, ADD its test here; do not re-run mfa-enforce-2026-11.sql, which would replace this.
create or replace function public.crm_mfa_ok() returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  sid text;
begin
  sid := auth.jwt() ->> 'session_id';
  -- A pass that names no sign-in is not one the sign-in system issued. Definite no.
  if sid is null or sid !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then return false; end if;
  return public.crm_login_live(sid::uuid, auth.uid());
exception when others then
  -- The sign-in system's own tables could not be read (a platform change). Do not lock everybody out: answer yes, and let
  -- crm_login_gate_check() raise the alarm. (A cancelled or timed-out query is not caught here; it stays an error.)
  return true;
end
$$;
revoke all on function public.crm_mfa_ok() from public, anon;
grant execute on function public.crm_mfa_ok() to authenticated;

-- ── 3. The same rule on file storage ─────────────────────────────────────────
drop policy if exists crm_login_required on storage.objects;
create policy crm_login_required on storage.objects as restrictive for all to authenticated
  using ((select public.crm_mfa_ok())) with check ((select public.crm_mfa_ok()));

-- ── 4. The health check the sign-in watch calls ──────────────────────────────
-- Answers 'ok', or one plain sentence saying what is wrong. Server only. It never raises.
create or replace function public.crm_login_gate_check() returns text
language plpgsql security definer set search_path = ''
as $$
declare
  s record;
  missing text;
begin
  if pg_get_functiondef('public.crm_mfa_ok()'::regprocedure) not like '%crm_login_live%' then
    return 'crm_mfa_ok() no longer asks about the sign-in: it has been replaced';
  end if;
  -- the lookup itself, run plainly so an error is seen here and not swallowed
  select x.id, x.user_id into s
    from auth.sessions x join auth.users u on u.id = x.user_id
   where (x.not_after is null or x.not_after > now()) and (u.banned_until is null or u.banned_until <= now()) and u.deleted_at is null
   limit 1;
  if found and not public.crm_login_live(s.id, s.user_id) then return 'an open sign-in is being refused'; end if;
  if public.crm_login_live(gen_random_uuid(), gen_random_uuid()) then return 'a sign-in that does not exist is being let in'; end if;
  -- every table a sign-in can reach still carries the rule (a new table added later without it shows up here)
  select string_agg(t, ', ' order by t) into missing from (
    select distinct tablename as t from pg_policies
     where schemaname = 'public' and permissive = 'PERMISSIVE' and (roles && array['authenticated', 'public']::name[])
    except
    select tablename from pg_policies where schemaname = 'public' and policyname = 'crm_mfa_required'
  ) m;
  if missing is not null then return 'tables a sign-in can reach without the cut-off rule: ' || missing; end if;
  if not exists (select 1 from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname = 'crm_mfa_required_rt') then
    return 'live updates (realtime.messages) no longer carry the cut-off rule';
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'crm_login_required') then
    return 'file storage (storage.objects) no longer carries the cut-off rule';
  end if;
  return 'ok';
exception when others then
  return 'the cut-off rule cannot read the sign-in system: ' || sqlerrm;
end
$$;
revoke all on function public.crm_login_gate_check() from public, anon, authenticated;
grant execute on function public.crm_login_gate_check() to service_role;

-- ── Checks: each one stops the whole file, and nothing is changed ────────────
do $$
declare
  r record;
  b record;
  keep text := current_setting('request.jwt.claims', true);
  n_live int := 0;
  n_paused int := 0;
  seen int;
  with_profile boolean;
  verdict text;
  claim text;
begin
  select * into b from _cutoff_before;

  -- nothing else moved
  if (select count(*) from pg_policies where schemaname = 'public' and policyname = 'crm_mfa_required') <> b.hooks then raise exception 'CHECK FAILED: the number of tables carrying the rule changed'; end if;
  if (select count(*) from pg_policies where schemaname = 'public') <> b.public_policies then raise exception 'CHECK FAILED: a rule on a CRM table was added or removed'; end if;
  if (select count(*) from auth.sessions) <> b.sessions then raise exception 'CHECK FAILED: the number of sign-ins changed (nobody may be signed out by this file)'; end if;
  if (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'crm_login_required' and permissive = 'RESTRICTIVE' and roles = array['authenticated']::name[] and cmd = 'ALL') <> 1 then
    raise exception 'CHECK FAILED: the file-storage rule is not in place as written';
  end if;

  -- who may call what
  if has_function_privilege('anon', 'public.crm_mfa_ok()', 'execute') then raise exception 'CHECK FAILED: someone not signed in can call crm_mfa_ok()'; end if;
  if not has_function_privilege('authenticated', 'public.crm_mfa_ok()', 'execute') then raise exception 'CHECK FAILED: a signed-in browser cannot call crm_mfa_ok(); every table read would fail'; end if;
  if has_function_privilege('anon', 'public.crm_login_live(uuid, uuid)', 'execute') or has_function_privilege('authenticated', 'public.crm_login_live(uuid, uuid)', 'execute') then raise exception 'CHECK FAILED: a browser can call crm_login_live()'; end if;
  if has_function_privilege('anon', 'public.crm_login_gate_check()', 'execute') or has_function_privilege('authenticated', 'public.crm_login_gate_check()', 'execute') then raise exception 'CHECK FAILED: a browser can call crm_login_gate_check()'; end if;
  if not has_function_privilege('service_role', 'public.crm_login_gate_check()', 'execute') then raise exception 'CHECK FAILED: the server cannot call crm_login_gate_check()'; end if;
  if exists (select 1 from pg_proc p where p.oid in ('public.crm_mfa_ok()'::regprocedure, 'public.crm_login_live(uuid, uuid)'::regprocedure, 'public.crm_login_gate_check()'::regprocedure)
              and (not p.prosecdef or p.proconfig is null or not ('search_path=""' = any (p.proconfig) or 'search_path=' = any (p.proconfig)))) then
    raise exception 'CHECK FAILED: a function is not definer-with-fixed-search-path';
  end if;

  -- EVERY open sign-in on the system, tried one by one through the real rules, as that person's browser would
  for r in
    select s.id, s.user_id, coalesce(u.banned_until > now(), false) as paused
      from auth.sessions s join auth.users u on u.id = s.user_id
     where s.not_after is null or s.not_after > now()
  loop
    claim := json_build_object('sub', r.user_id, 'role', 'authenticated', 'session_id', r.id)::text;
    perform set_config('request.jwt.claims', claim, true);
    with_profile := exists (select 1 from public.crm_profiles p where p.id = r.user_id);
    execute 'set local role authenticated';
    select count(*) into seen from public.crm_profiles p where p.id = r.user_id;
    execute 'reset role';
    if r.paused then
      n_paused := n_paused + 1;
      if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a paused login passes'; end if;
      if seen <> 0 then raise exception 'CHECK FAILED: a paused login can still read its profile'; end if;
    else
      n_live := n_live + 1;
      if not public.crm_mfa_ok() then raise exception 'CHECK FAILED: an open sign-in of a login that is not paused is refused (sign-in %)', r.id; end if;
      if with_profile and seen <> 1 then raise exception 'CHECK FAILED: an open sign-in can no longer read its own profile (sign-in %)', r.id; end if;
    end if;
  end loop;

  -- a pass whose sign-in does not exist: refused (whoever it claims to be), and it reads nothing
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated', 'session_id', gen_random_uuid())::text, true);
  if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a pass for a sign-in that does not exist passes'; end if;
  select s.user_id into r from auth.sessions s join public.crm_profiles p on p.id = s.user_id limit 1;
  if found then
    perform set_config('request.jwt.claims', json_build_object('sub', r.user_id, 'role', 'authenticated', 'session_id', gen_random_uuid())::text, true);
    if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a pass for a sign-in that does not exist passes (a real login named)'; end if;
    execute 'set local role authenticated';
    select count(*) into seen from public.crm_profiles p where p.id = r.user_id;
    execute 'reset role';
    if seen <> 0 then raise exception 'CHECK FAILED: a pass for a sign-in that does not exist can read a profile'; end if;
    -- another login's open sign-in does not help
    perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated', 'session_id', (select id from auth.sessions limit 1))::text, true);
    if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a pass naming somebody else''s sign-in passes'; end if;
  end if;
  -- a pass that names no sign-in, or nonsense
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a pass that names no sign-in passes'; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated', 'session_id', 'not-an-id')::text, true);
  if public.crm_mfa_ok() then raise exception 'CHECK FAILED: a pass with a nonsense sign-in passes'; end if;
  perform set_config('request.jwt.claims', '', true);
  if public.crm_mfa_ok() then raise exception 'CHECK FAILED: no pass at all passes'; end if;

  perform set_config('request.jwt.claims', coalesce(keep, ''), true);

  verdict := public.crm_login_gate_check();
  if verdict <> 'ok' then raise exception 'CHECK FAILED: the health check says: %', verdict; end if;

  raise notice 'login-cutoff-2026-12: ok. % open sign-ins pass, % belonging to a paused login are refused; % tables, live updates and file storage carry the rule.', n_live, n_paused, b.hooks;
end
$$;

commit;

-- Tell the API layer about the new function straight away (it also notices by itself).
notify pgrst, 'reload schema';

-- ── To undo ──────────────────────────────────────────────────────────────────
-- Back to how it was on Dec 8: the rule on every table stays, and answers "yes" to everyone. Nobody is signed out.
--
--   begin;
--   create or replace function public.crm_mfa_ok() returns boolean
--     language sql stable security definer set search_path = public, auth as $fn$ select true $fn$;
--   drop policy if exists crm_login_required on storage.objects;
--   drop function if exists public.crm_login_gate_check();
--   drop function if exists public.crm_login_live(uuid, uuid);
--   commit;
