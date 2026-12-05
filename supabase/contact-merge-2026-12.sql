-- Contact merge, rebuilt (2026-12). Replaces the merge that lived in the API route, which moved 7 of the ~36 places a
-- contact's id is kept and then deleted the duplicate (campaign history, filed emails, opens, calls and texts went with it
-- or were left pointing at nothing). The route was switched off on 2026-12-04; this is what it calls from now on.
--
-- ADDS ONLY. Nothing in an existing table, row, rule or trigger is changed by running this file.
--
--  crm_contact_merges   One row per merge: both cards as they were, every row that moved (so a wrong merge can be put
--                       back by hand), every row folded away on a clash (kept here in full), and the duplicate's
--                       unsubscribe code and addresses (old unsubscribe links keep working through this table).
--  crm_contact_review   Pairs a person marked "not duplicates", and "skip for 90 days" on the Contacts to complete list.
--  crm_contact_link_rules()            The list of every place a contact's id is kept, and what a merge does there.
--  crm_contact_link_counts(ids)        How many linked records each card has, by place (for the merge window).
--  crm_contact_merge_cards(a, b)       Both cards exactly as the database holds them (for the preview).
--  crm_merge_contacts(keeper, dup, by, patch, expect, dry)
--      Moves EVERYTHING that points at the duplicate onto the keeper, writes the keeper's merged fields (patch, worked
--      out by src/lib/merge-contacts-rules.ts), deletes the duplicate and records it. All or nothing.
--      dry = true does the whole merge, reports what it did, and undoes it: that is the preview.
--      It REFUSES, changing nothing, when:
--        UNKNOWN_LINK   the database links to contacts somewhere this file has no rule for (a table added later)
--        CHANGED        either card changed since the preview was shown
--        WOULD_REOPEN   the result would make a stopped (unsubscribed or bounced) address mailable again
--        LEFT_BEHIND    anything still points at the duplicate after the moves
--
-- Both tables: row level security on, no policies (the server's service key only). All four functions: service role only.
begin;

create table if not exists public.crm_contact_merges (
  id uuid primary key default gen_random_uuid(),
  keeper uuid not null,
  dup uuid not null,
  business_unit text,
  merged_by uuid,
  merged_at timestamptz not null default now(),
  dup_before jsonb not null,
  keeper_before jsonb not null,
  keeper_after jsonb,
  moved jsonb not null default '{}'::jsonb,
  folded jsonb not null default '[]'::jsonb,
  dup_unsubscribe_token text,
  dup_emails text[] not null default '{}'
);
create index if not exists crm_contact_merges_dup_idx on public.crm_contact_merges (dup);
create index if not exists crm_contact_merges_keeper_idx on public.crm_contact_merges (keeper);
create index if not exists crm_contact_merges_token_idx on public.crm_contact_merges (dup_unsubscribe_token) where dup_unsubscribe_token is not null;
alter table public.crm_contact_merges enable row level security;

create table if not exists public.crm_contact_review (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('not_duplicates', 'skip')),
  client_a uuid not null references public.crm_clients(id) on delete cascade,
  client_b uuid references public.crm_clients(id) on delete cascade,
  business_unit text,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  constraint crm_contact_review_shape check ((kind = 'not_duplicates') = (client_b is not null)),
  constraint crm_contact_review_order check (client_b is null or client_a < client_b)
);
create unique index if not exists crm_contact_review_pair_uq on public.crm_contact_review (client_a, client_b) where kind = 'not_duplicates';
create unique index if not exists crm_contact_review_skip_uq on public.crm_contact_review (client_a) where kind = 'skip';
create index if not exists crm_contact_review_b_idx on public.crm_contact_review (client_b) where client_b is not null;
alter table public.crm_contact_review enable row level security;

-- Every place a contact's id is kept. The same list is in src/lib/merge-contacts-rules.ts (CONTACT_LINKS), and a test
-- holds the two equal. A link the database has that is NOT listed here stops a merge before it changes anything.
--   move    repoint the rows to the keeper
--   fold    repoint; where the keeper already has the same thing, the two rows are combined (each one by name below)
--   array   a list of ids: swap the id inside the list
--   json    the id sits inside a json column, at key "k"
--   text    the id sits inside a text key (email drafts)
--   cache   a cache that rebuilds itself: rows that mention the duplicate are dropped
--   own     this file's own tables
create or replace function public.crm_contact_link_rules() returns jsonb language sql immutable as $fn$
  select '[
    {"t":"crm_campaign_enrollments","c":"client_id","how":"fold"},
    {"t":"crm_action_plan_enrollments","c":"client_id","how":"fold"},
    {"t":"crm_client_activities","c":"client_id","how":"fold"},
    {"t":"crm_contact_lock_exceptions","c":"client_id","how":"fold"},
    {"t":"crm_drive_doc_links","c":"client_id","how":"fold"},
    {"t":"crm_lead_sla_alerts","c":"client_id","how":"fold"},
    {"t":"crm_listing_contacts","c":"client_id","how":"fold"},
    {"t":"crm_need_matches","c":"client_id","how":"fold"},
    {"t":"crm_tag_review_skips","c":"row_id","how":"fold"},
    {"t":"crm_campaign_sends","c":"client_id","how":"move"},
    {"t":"crm_action_plan_sends","c":"client_id","how":"move"},
    {"t":"site_visitor_links","c":"client_id","how":"move"},
    {"t":"email_tracking_events","c":"client_id","how":"move"},
    {"t":"crm_activity","c":"client_id","how":"move"},
    {"t":"crm_call_log","c":"contact_id","how":"move"},
    {"t":"crm_calls","c":"client_id","how":"move"},
    {"t":"crm_client_docs","c":"client_id","how":"move"},
    {"t":"crm_deal_emails","c":"client_id","how":"move"},
    {"t":"crm_deals","c":"client_id","how":"move"},
    {"t":"crm_form_submissions","c":"client_id","how":"move"},
    {"t":"crm_owner_reports","c":"client_id","how":"move"},
    {"t":"crm_property_tenants","c":"contact_id","how":"move"},
    {"t":"crm_prospective_properties","c":"contact_id","how":"move"},
    {"t":"crm_prospective_properties","c":"owner_client_id","how":"move"},
    {"t":"crm_secure_requests","c":"client_id","how":"move"},
    {"t":"crm_tasks","c":"client_id","how":"move"},
    {"t":"crm_text_messages","c":"contact_id","how":"move"},
    {"t":"email_lead_imports","c":"client_id","how":"move"},
    {"t":"site_contact_alerts","c":"client_id","how":"move"},
    {"t":"crm_note_history","c":"entity_id","how":"move"},
    {"t":"crm_notifications","c":"entity_id","how":"move"},
    {"t":"crm_clients","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_client_activities","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_deal_meetings","c":"attendee_ids","how":"array"},
    {"t":"crm_deals","c":"additional_contact_ids","how":"array"},
    {"t":"crm_deals","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_listing_vendors","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_listings","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_property_tenants","c":"tagged_contact_ids","how":"array"},
    {"t":"office_suites","c":"tagged_contact_ids","how":"array"},
    {"t":"crm_scheduled_emails","c":"payload","how":"json","k":"clientId"},
    {"t":"site_events","c":"meta","how":"json","k":"client_id"},
    {"t":"crm_email_drafts","c":"draft_key","how":"text"},
    {"t":"crm_engagement_cache","c":"payload","how":"cache"},
    {"t":"crm_contact_review","c":"client_a","how":"own"},
    {"t":"crm_contact_review","c":"client_b","how":"own"},
    {"t":"crm_contact_merges","c":"keeper","how":"own"}
  ]'::jsonb
$fn$;

-- How many linked records each card has, by place: { "<card id>": { "table.column": n } }. One pass per place for all
-- the cards asked about (the merge window asks for every card in every group at once).
create or replace function public.crm_contact_link_counts(p_ids uuid[]) returns jsonb
language plpgsql stable set search_path = public as $fn$
declare
  r jsonb; rec record; pid uuid; q text; k text;
  ids uuid[] := coalesce(p_ids, '{}'::uuid[]);
  res jsonb := '{}'::jsonb;
begin
  foreach pid in array ids loop res := res || jsonb_build_object(pid::text, '{}'::jsonb); end loop;
  if cardinality(ids) = 0 then return res; end if;
  for r in select * from jsonb_array_elements(public.crm_contact_link_rules()) loop
    k := (r->>'t') || '.' || (r->>'c');
    if r->>'how' in ('move', 'fold') then
      q := format('select %I::text as id, count(*) as n from public.%I where %I = any($1) group by 1', r->>'c', r->>'t', r->>'c');
    elsif r->>'how' = 'array' then
      q := format('select x::text as id, count(*) as n from (select distinct t.ctid, x from public.%I t cross join lateral unnest(t.%I) x where t.%I && $1 and x = any($1)) s group by 1',
                  r->>'t', r->>'c', r->>'c');
    elsif r->>'how' = 'json' then
      q := format('select %I->>%L as id, count(*) as n from public.%I where %I->>%L = any($1::text[]) group by 1', r->>'c', r->>'k', r->>'t', r->>'c', r->>'k');
    elsif r->>'how' = 'text' then
      q := format('select i::text as id, count(*) as n from public.%I t join unnest($1) i on position(i::text in t.%I) > 0 group by 1', r->>'t', r->>'c');
    else
      continue;
    end if;
    for rec in execute q using ids loop
      res := jsonb_set(res, array[rec.id, k], to_jsonb(rec.n));
    end loop;
  end loop;
  return res;
end
$fn$;

create or replace function public.crm_contact_merge_cards(p_a uuid, p_b uuid) returns jsonb
language sql stable set search_path = public as $fn$
  select jsonb_build_object(
    'a', (select to_jsonb(c) from public.crm_clients c where c.id = p_a),
    'b', (select to_jsonb(c) from public.crm_clients c where c.id = p_b))
$fn$;

create or replace function public.crm_merge_contacts(
  p_keeper uuid, p_dup uuid, p_by uuid,
  p_patch jsonb default '{}'::jsonb, p_expect jsonb default null, p_dry boolean default false
) returns jsonb language plpgsql set search_path = public as $fn$
declare
  v_rules constant jsonb := public.crm_contact_link_rules();
  -- The keeper's fields a merge may never set.
  v_locked constant text[] := array['id', 'business_unit', 'org_id', 'unsubscribe_token'];
  kb jsonb; db jsonb; ka jsonb; fin jsonb;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_early jsonb; v_late_email text; v_set text; v_bad text; v_unknown text; v_left text;
  r jsonb; rec record; lst jsonb; n bigint; has_id boolean; tot bigint := 0;
  v_moved jsonb := '{}'::jsonb; v_folded jsonb := '[]'::jsonb; v_result jsonb; mid uuid;
  d_emails text[]; f_emails text[]; d_name text; newkey text;
  v_bounced_dup boolean := false;
begin
  if p_keeper is null or p_dup is null or p_keeper = p_dup then raise exception 'SAME_CARD: the two cards are the same'; end if;

  -- 1. A link this file does not know about stops everything here.
  select string_agg(x.tbl || '.' || x.col, ', ' order by x.tbl, x.col) into v_unknown from (
    select cl.relname::text as tbl, a.attname::text as col
      from pg_constraint con join pg_class cl on cl.oid = con.conrelid
      join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
     where con.contype = 'f' and con.confrelid = 'public.crm_clients'::regclass
    union
    select c.table_name::text, c.column_name::text
      from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
     where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.column_name ~ '(client|contact|attendee)_ids?$'
  ) x where not exists (select 1 from jsonb_array_elements(v_rules) q where q->>'t' = x.tbl and q->>'c' = x.col);
  if v_unknown is not null then
    raise exception 'UNKNOWN_LINK: the database links to contacts in a place the merge has no rule for (%). Nothing was changed.', v_unknown;
  end if;

  begin
    -- 2. Lock both cards (always in the same order) and read them.
    perform 1 from public.crm_clients where id in (p_keeper, p_dup) order by id for update;
    select to_jsonb(c) into kb from public.crm_clients c where c.id = p_keeper;
    select to_jsonb(c) into db from public.crm_clients c where c.id = p_dup;
    if kb is null then raise exception 'NOT_FOUND: the card to keep no longer exists'; end if;
    if db is null then raise exception 'NOT_FOUND: the duplicate card no longer exists'; end if;
    if (kb->>'business_unit') is distinct from (db->>'business_unit') then
      raise exception 'DIFFERENT_WORKSPACE: the two cards are in different workspaces';
    end if;
    if p_expect is not null and ((p_expect->'keeper') is distinct from kb or (p_expect->'dup') is distinct from db) then
      raise exception 'CHANGED: one of these cards was changed after the preview was shown. Look at the preview again.';
    end if;

    -- 3. The keeper's merged fields. Only real card fields, never the locked ones.
    select string_agg(k, ', ') into v_bad from jsonb_object_keys(v_patch) k
     where k = any (v_locked) or not exists (select 1 from information_schema.columns c
                     where c.table_schema = 'public' and c.table_name = 'crm_clients' and c.column_name = k);
    if v_bad is not null then raise exception 'BAD_PATCH: the merge may not set %', v_bad; end if;
    fin := kb || v_patch;

    -- A stopped address stays stopped. The keeper's own stop is never lifted, and a duplicate's stop is only left
    -- behind when none of the duplicate's addresses end up on the keeper.
    select coalesce(array_agg(distinct lower(btrim(e))) filter (where btrim(e) <> ''), '{}') into d_emails
      from (select db->>'email' as e union all
            select jsonb_array_elements_text(case when jsonb_typeof(db->'extra_emails') = 'array' then db->'extra_emails' else '[]'::jsonb end)) s
     where e is not null;
    select coalesce(array_agg(distinct lower(btrim(e))) filter (where btrim(e) <> ''), '{}') into f_emails
      from (select fin->>'email' as e union all
            select jsonb_array_elements_text(case when jsonb_typeof(fin->'extra_emails') = 'array' then fin->'extra_emails' else '[]'::jsonb end)) s
     where e is not null;
    if (kb->>'unsubscribed_at') is not null and (fin->>'unsubscribed_at') is null then
      raise exception 'WOULD_REOPEN: the card to keep is unsubscribed and the merge would lift that';
    end if;
    if (db->>'unsubscribed_at') is not null and (fin->>'unsubscribed_at') is null and d_emails && f_emails then
      raise exception 'WOULD_REOPEN: the duplicate is unsubscribed or bounced and its address would become mailable on the kept card';
    end if;
    -- A duplicate stopped because its ADDRESS is dead (it is on the dead-address list) may leave the keeper mailable at
    -- the keeper's own address. A duplicate stopped for any other reason (the person asked) stops the keeper too.
    if (db->>'unsubscribed_at') is not null and (fin->>'unsubscribed_at') is null
       and not exists (select 1 from public.crm_dead_emails de where de.email = any (d_emails)) then
      raise exception 'WOULD_REOPEN: the duplicate is unsubscribed, so the kept card must be unsubscribed too';
    end if;
    -- Past the three checks above, a stopped duplicate next to a mailable keeper can only be a dead ADDRESS.
    v_bounced_dup := (db->>'unsubscribed_at') is not null and (fin->>'unsubscribed_at') is null;

    -- Written BEFORE any open/bounce records move: the "learn a dead address" trigger looks for a recent bounce on the
    -- card being stopped, and must not find the duplicate's bounce there and list the keeper's good address.
    -- The email itself waits until the duplicate is gone (two cards cannot hold one address).
    v_early := v_patch;
    if v_patch ? 'email' and lower(btrim(coalesce(v_patch->>'email', ''))) is distinct from lower(btrim(coalesce(kb->>'email', ''))) then
      v_late_email := v_patch->>'email';
      v_early := v_patch - 'email';
    end if;
    select string_agg(format('%I = (jsonb_populate_record(null::public.crm_clients, $1)).%I', k, k), ', ') into v_set
      from jsonb_object_keys(v_early) k;
    if v_set is not null then
      execute format('update public.crm_clients set %s where id = $2', v_set) using v_early, p_keeper;
      -- The note-history trigger cannot know who merged: say so on the entry it just wrote.
      update public.crm_note_history set edited_by = p_by
       where entity_type = 'client' and entity_id = p_keeper and edited_by is null and created_at = now();
    end if;

    -- 4. Clashes first: where both cards have the same thing, combine the two rows. The duplicate's row is kept in
    --    full in the merge record before it goes.
    -- 4a. Both in the same campaign: one enrollment. Inactive wins (never mail the same person twice), the later
    --     next send wins, the earlier enrollment date wins. The duplicate's send history moves to the kept enrollment.
    --     One exception: a duplicate that was only switched off because its address bounced does not switch off the
    --     keeper, who has a working address. The keeper's own schedule stands.
    for rec in select d.id as did, k.id as kid, to_jsonb(d) as drow
                 from public.crm_campaign_enrollments d
                 join public.crm_campaign_enrollments k on k.campaign_id = d.campaign_id and k.client_id = p_keeper
                where d.client_id = p_dup loop
      update public.crm_campaign_sends set enrollment_id = rec.kid where enrollment_id = rec.did;
      get diagnostics n = row_count;
      update public.crm_campaign_enrollments k set
        active = case when v_bounced_dup then k.active else k.active and coalesce((rec.drow->>'active')::boolean, true) end,
        next_send_at = case when v_bounced_dup then k.next_send_at
                            when k.next_send_at is null then (rec.drow->>'next_send_at')::timestamptz
                            when (rec.drow->>'next_send_at') is null then k.next_send_at
                            else greatest(k.next_send_at, (rec.drow->>'next_send_at')::timestamptz) end,
        enrolled_at = least(k.enrolled_at, (rec.drow->>'enrolled_at')::timestamptz),
        merge_fields = case when jsonb_typeof(rec.drow->'merge_fields') = 'object' and jsonb_typeof(k.merge_fields) = 'object' then (rec.drow->'merge_fields') || k.merge_fields
                            when k.merge_fields is null and jsonb_typeof(rec.drow->'merge_fields') = 'object' then rec.drow->'merge_fields'
                            else k.merge_fields end
       where k.id = rec.kid;
      delete from public.crm_campaign_enrollments where id = rec.did;
      v_folded := v_folded || jsonb_build_object('table', 'crm_campaign_enrollments', 'kept', rec.kid, 'sends_moved', n, 'row', rec.drow);
    end loop;

    -- 4b. Both on the same action plan: the further-along step wins, with its next step time.
    for rec in select d.id as did, k.id as kid, to_jsonb(d) as drow
                 from public.crm_action_plan_enrollments d
                 join public.crm_action_plan_enrollments k on k.plan_id = d.plan_id and k.client_id = p_keeper
                where d.client_id = p_dup loop
      update public.crm_action_plan_sends set enrollment_id = rec.kid where enrollment_id = rec.did;
      get diagnostics n = row_count;
      update public.crm_action_plan_enrollments k set
        next_step_at = case when coalesce((rec.drow->>'current_step')::int, 0) > coalesce(k.current_step, 0) then (rec.drow->>'next_step_at')::timestamptz
                            when coalesce((rec.drow->>'current_step')::int, 0) < coalesce(k.current_step, 0) then k.next_step_at
                            else greatest(k.next_step_at, (rec.drow->>'next_step_at')::timestamptz) end,
        current_step = greatest(coalesce(k.current_step, 0), coalesce((rec.drow->>'current_step')::int, 0)),
        started_at = least(k.started_at, (rec.drow->>'started_at')::timestamptz),
        completed_at = coalesce(k.completed_at, (rec.drow->>'completed_at')::timestamptz),
        active = case when v_bounced_dup then coalesce(k.active, true) else coalesce(k.active, true) and coalesce((rec.drow->>'active')::boolean, true) end
       where k.id = rec.kid;
      delete from public.crm_action_plan_enrollments where id = rec.did;
      v_folded := v_folded || jsonb_build_object('table', 'crm_action_plan_enrollments', 'kept', rec.kid, 'sends_moved', n, 'row', rec.drow);
    end loop;

    -- 4c. A team note from the same live sheet on both cards (one per card per sheet is allowed): the texts are joined.
    for rec in select d.id as did, k.id as kid, to_jsonb(d) as drow
                 from public.crm_client_activities d
                 join public.crm_client_activities k on k.client_id = p_keeper and k.sheet_doc_id = d.sheet_doc_id
                where d.client_id = p_dup and d.sheet_doc_id is not null loop
      update public.crm_client_activities k set
        note = case when coalesce(btrim(rec.drow->>'note'), '') = '' or k.note = rec.drow->>'note' then k.note
                    when coalesce(btrim(k.note), '') = '' then rec.drow->>'note'
                    else k.note || E'\n' || (rec.drow->>'note') end,
        tagged_contact_ids = array(select distinct x from unnest(k.tagged_contact_ids || array(select jsonb_array_elements_text(rec.drow->'tagged_contact_ids')::uuid)) x),
        tagged_listing_ids = array(select distinct x from unnest(k.tagged_listing_ids || array(select jsonb_array_elements_text(rec.drow->'tagged_listing_ids')::uuid)) x)
       where k.id = rec.kid;
      update public.crm_note_history set edited_by = p_by where entity_id = rec.kid and edited_by is null and created_at = now();
      delete from public.crm_client_activities where id = rec.did;
      v_folded := v_folded || jsonb_build_object('table', 'crm_client_activities', 'kept', rec.kid, 'row', rec.drow);
    end loop;

    -- 4d. The same thing recorded for both cards, where one row says it all: the duplicate's row is recorded and dropped.
    for rec in select to_jsonb(d) as drow from public.crm_contact_lock_exceptions d
                where d.client_id = p_dup and exists (select 1 from public.crm_contact_lock_exceptions k where k.client_id = p_keeper and k.user_id = d.user_id) loop
      delete from public.crm_contact_lock_exceptions where client_id = p_dup and user_id = (rec.drow->>'user_id')::uuid;
      v_folded := v_folded || jsonb_build_object('table', 'crm_contact_lock_exceptions', 'row', rec.drow);
    end loop;
    for rec in select d.id as did, to_jsonb(d) as drow from public.crm_drive_doc_links d
                where d.client_id = p_dup and exists (select 1 from public.crm_drive_doc_links k where k.client_id = p_keeper and k.doc_id = d.doc_id) loop
      delete from public.crm_drive_doc_links where id = rec.did;
      v_folded := v_folded || jsonb_build_object('table', 'crm_drive_doc_links', 'row', rec.drow);
    end loop;
    for rec in select d.id as did, to_jsonb(d) as drow from public.crm_listing_contacts d
                where d.client_id = p_dup and exists (select 1 from public.crm_listing_contacts k
                       where k.client_id = p_keeper and k.listing_id = d.listing_id and k.role is not distinct from d.role) loop
      delete from public.crm_listing_contacts where id = rec.did;
      v_folded := v_folded || jsonb_build_object('table', 'crm_listing_contacts', 'row', rec.drow);
    end loop;
    for rec in select to_jsonb(d) as drow from public.crm_tag_review_skips d
                where d.row_id = p_dup and exists (select 1 from public.crm_tag_review_skips k
                       where k.row_id = p_keeper and k.source = d.source and k.listing_id = d.listing_id) loop
      delete from public.crm_tag_review_skips where row_id = p_dup and source = rec.drow->>'source' and listing_id = (rec.drow->>'listing_id')::uuid;
      v_folded := v_folded || jsonb_build_object('table', 'crm_tag_review_skips', 'row', rec.drow);
    end loop;
    -- New-lead reminders already sent at the same level: the earlier time is kept, and both lists of who was told.
    for rec in select to_jsonb(d) as drow from public.crm_lead_sla_alerts d
                where d.client_id = p_dup and exists (select 1 from public.crm_lead_sla_alerts k where k.client_id = p_keeper and k.level = d.level) loop
      update public.crm_lead_sla_alerts k set
        sent_at = least(k.sent_at, (rec.drow->>'sent_at')::timestamptz),
        sent_to = array(select distinct x from unnest(coalesce(k.sent_to, '{}') || array(select jsonb_array_elements_text(case when jsonb_typeof(rec.drow->'sent_to') = 'array' then rec.drow->'sent_to' else '[]'::jsonb end))) x)
       where k.client_id = p_keeper and k.level = (rec.drow->>'level')::smallint;
      delete from public.crm_lead_sla_alerts where client_id = p_dup and level = (rec.drow->>'level')::smallint;
      v_folded := v_folded || jsonb_build_object('table', 'crm_lead_sla_alerts', 'row', rec.drow);
    end loop;
    -- The same property matched to both cards: the earlier first-seen, and "emailed" / "dismissed" if either was.
    for rec in select to_jsonb(d) as drow from public.crm_need_matches d
                where d.client_id = p_dup and exists (select 1 from public.crm_need_matches k where k.client_id = p_keeper and k.property_id = d.property_id) loop
      update public.crm_need_matches k set
        first_seen_at = least(k.first_seen_at, (rec.drow->>'first_seen_at')::timestamptz),
        emailed_at = coalesce(k.emailed_at, (rec.drow->>'emailed_at')::timestamptz),
        emailed_to = coalesce(k.emailed_to, rec.drow->>'emailed_to'),
        dismissed_at = coalesce(k.dismissed_at, (rec.drow->>'dismissed_at')::timestamptz),
        dismissed_by = coalesce(k.dismissed_by, (rec.drow->>'dismissed_by')::uuid)
       where k.client_id = p_keeper and k.property_id = (rec.drow->>'property_id')::uuid;
      delete from public.crm_need_matches where client_id = p_dup and property_id = (rec.drow->>'property_id')::uuid;
      v_folded := v_folded || jsonb_build_object('table', 'crm_need_matches', 'row', rec.drow);
    end loop;

    -- 5. Everything else moves. Tables with an id column have the moved rows' ids written down; the rest, a count.
    for r in select * from jsonb_array_elements(v_rules) loop
      continue when r->>'how' not in ('move', 'fold');
      select exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = r->>'t' and c.column_name = 'id') into has_id;
      if has_id then
        execute format('with u as (update public.%I set %I = $1 where %I = $2 returning id) select coalesce(jsonb_agg(id), ''[]''::jsonb) from u', r->>'t', r->>'c', r->>'c')
          into lst using p_keeper, p_dup;
        n := jsonb_array_length(lst);
      else
        execute format('update public.%I set %I = $1 where %I = $2', r->>'t', r->>'c', r->>'c') using p_keeper, p_dup;
        get diagnostics n = row_count;
        lst := to_jsonb(n);
      end if;
      if n > 0 then v_moved := v_moved || jsonb_build_object((r->>'t') || '.' || (r->>'c'), lst); tot := tot + n; end if;
    end loop;

    -- 6. Lists of ids: the duplicate's id is swapped for the keeper's, once, in its place.
    for r in select * from jsonb_array_elements(v_rules) loop
      continue when r->>'how' <> 'array';
      execute format('with u as (update public.%I set %I = array(select x from unnest(array_replace(%I, $1, $2)) with ordinality q(x, o) group by x order by min(o)) where %I @> array[$1] returning id) select coalesce(jsonb_agg(id), ''[]''::jsonb) from u',
                     r->>'t', r->>'c', r->>'c', r->>'c') into lst using p_dup, p_keeper;
      if jsonb_array_length(lst) > 0 then v_moved := v_moved || jsonb_build_object((r->>'t') || '.' || (r->>'c'), lst); tot := tot + jsonb_array_length(lst); end if;
    end loop;
    -- A card never tags itself, and a deal's main contact is not also one of its "additional" contacts.
    update public.crm_clients set tagged_contact_ids = array_remove(tagged_contact_ids, p_keeper) where id = p_keeper and tagged_contact_ids @> array[p_keeper];
    update public.crm_deals set additional_contact_ids = array_remove(additional_contact_ids, p_keeper) where client_id = p_keeper and additional_contact_ids @> array[p_keeper];

    -- 7. The id inside a json column (send-later emails, website visit records).
    for r in select * from jsonb_array_elements(v_rules) loop
      continue when r->>'how' <> 'json';
      execute format('with u as (update public.%I set %I = jsonb_set(%I, array[%L], to_jsonb($1)) where %I->>%L = $2 returning id) select coalesce(jsonb_agg(id), ''[]''::jsonb) from u',
                     r->>'t', r->>'c', r->>'c', r->>'k', r->>'c', r->>'k') into lst using p_keeper::text, p_dup::text;
      if jsonb_array_length(lst) > 0 then v_moved := v_moved || jsonb_build_object((r->>'t') || '.' || (r->>'c'), lst); tot := tot + jsonb_array_length(lst); end if;
    end loop;

    -- 8. Unsent email drafts written from the duplicate's card. If the same person also has a draft on the keeper under
    --    the same key, the newer one stays and the other is kept in the merge record.
    for rec in select to_jsonb(d) as drow, d.user_id, d.draft_key, d.updated_at from public.crm_email_drafts d where position(p_dup::text in d.draft_key) > 0 loop
      newkey := replace(rec.draft_key, p_dup::text, p_keeper::text);
      if exists (select 1 from public.crm_email_drafts k where k.user_id = rec.user_id and k.draft_key = newkey) then
        if exists (select 1 from public.crm_email_drafts k where k.user_id = rec.user_id and k.draft_key = newkey and k.updated_at >= rec.updated_at) then
          delete from public.crm_email_drafts where user_id = rec.user_id and draft_key = rec.draft_key;
          v_folded := v_folded || jsonb_build_object('table', 'crm_email_drafts', 'row', rec.drow);
          continue;
        end if;
        v_folded := v_folded || jsonb_build_object('table', 'crm_email_drafts', 'row',
          (select to_jsonb(k) from public.crm_email_drafts k where k.user_id = rec.user_id and k.draft_key = newkey));
        delete from public.crm_email_drafts where user_id = rec.user_id and draft_key = newkey;
      end if;
      update public.crm_email_drafts set draft_key = newkey, context = replace(context::text, p_dup::text, p_keeper::text)::jsonb
       where user_id = rec.user_id and draft_key = rec.draft_key;
      v_moved := v_moved || jsonb_build_object('crm_email_drafts.draft_key', coalesce(v_moved->'crm_email_drafts.draft_key', '[]'::jsonb) || to_jsonb(newkey));
      tot := tot + 1;
    end loop;

    -- 9. Caches that rebuild themselves, and this file's own tables.
    delete from public.crm_engagement_cache where position(p_dup::text in payload::text) > 0;
    update public.crm_contact_merges set keeper = p_keeper where keeper = p_dup;   -- an earlier merge INTO the duplicate now leads here
    for rec in select id, case when client_a = p_dup then client_b else client_a end as other
                 from public.crm_contact_review where kind = 'not_duplicates' and (client_a = p_dup or client_b = p_dup) loop
      delete from public.crm_contact_review where id = rec.id;
      if rec.other <> p_keeper then   -- "X is not the duplicate" still holds for the kept card
        insert into public.crm_contact_review (kind, client_a, client_b, business_unit, created_by)
        values ('not_duplicates', least(rec.other, p_keeper), greatest(rec.other, p_keeper), kb->>'business_unit', p_by)
        on conflict do nothing;
      end if;
    end loop;
    delete from public.crm_contact_review where kind = 'skip' and client_a = p_dup;

    -- 10. Count again. If anything still points at the duplicate, stop: everything above is undone.
    v_left := null;
    for r in select * from jsonb_array_elements(v_rules) loop
      if r->>'how' in ('move', 'fold', 'own') then
        execute format('select count(*) from public.%I where %I = $1', r->>'t', r->>'c') into n using p_dup;
      elsif r->>'how' = 'array' then
        execute format('select count(*) from public.%I where %I @> array[$1]', r->>'t', r->>'c') into n using p_dup;
      elsif r->>'how' = 'json' then
        execute format('select count(*) from public.%I where %I->>%L = $1', r->>'t', r->>'c', r->>'k') into n using p_dup::text;
      elsif r->>'how' = 'text' then
        execute format('select count(*) from public.%I where position($1 in %I) > 0', r->>'t', r->>'c') into n using p_dup::text;
      else
        continue;
      end if;
      if n > 0 then v_left := coalesce(v_left || ', ', '') || (r->>'t') || '.' || (r->>'c') || ' (' || n || ')'; end if;
    end loop;
    if v_left is not null then
      raise exception 'LEFT_BEHIND: records still point at the duplicate: %. Nothing was changed.', v_left;
    end if;

    -- 11. The duplicate goes (the delete trigger writes its own audit entry), then the keeper takes the email if needed.
    delete from public.crm_clients where id = p_dup;
    if v_late_email is not null then
      update public.crm_clients set email = v_late_email where id = p_keeper;
    end if;
    select to_jsonb(c) into ka from public.crm_clients c where c.id = p_keeper;

    -- 12. The record, and a line on the kept card.
    d_name := coalesce(nullif(btrim(coalesce(db->>'first_name', '') || ' ' || coalesce(db->>'last_name', '')), ''), nullif(db->>'business_name', ''), db->>'email', 'a card with no name');
    insert into public.crm_contact_merges (keeper, dup, business_unit, merged_by, dup_before, keeper_before, keeper_after, moved, folded, dup_unsubscribe_token, dup_emails)
    values (p_keeper, p_dup, kb->>'business_unit', p_by, db, kb, ka, v_moved, v_folded, nullif(db->>'unsubscribe_token', ''), d_emails)
    returning id into mid;
    insert into public.crm_client_activities (client_id, agent_id, type, note)
    values (p_keeper, p_by, 'note', 'Merged with a duplicate card (' || d_name || '). ' || tot || ' linked record' || case when tot = 1 then '' else 's' end || ' moved here'
            || case when jsonb_array_length(v_folded) > 0 then ', ' || jsonb_array_length(v_folded) || ' combined' else '' end || '.');

    v_result := jsonb_build_object('ok', true, 'dry', false, 'merge_id', mid, 'records_moved', tot,
      'moved', (select coalesce(jsonb_object_agg(e.key, case when jsonb_typeof(e.value) = 'array' then to_jsonb(jsonb_array_length(e.value)) else e.value end), '{}'::jsonb) from jsonb_each(v_moved) e),
      'folded', (select coalesce(jsonb_agg(jsonb_build_object('table', f->>'table')), '[]'::jsonb) from jsonb_array_elements(v_folded) f),
      'keeper', ka);
    if p_dry then raise exception 'dry run' using errcode = 'MGDRY'; end if;
  exception when sqlstate 'MGDRY' then
    -- The preview: everything inside the block above has just been undone. Only the report survives.
    return (v_result - 'merge_id') || jsonb_build_object('dry', true);
  end;
  return v_result;
end
$fn$;

revoke all on function public.crm_contact_link_rules() from public, anon, authenticated;
revoke all on function public.crm_contact_link_counts(uuid[]) from public, anon, authenticated;
revoke all on function public.crm_contact_merge_cards(uuid, uuid) from public, anon, authenticated;
revoke all on function public.crm_merge_contacts(uuid, uuid, uuid, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.crm_contact_link_rules() to service_role;
grant execute on function public.crm_contact_link_counts(uuid[]) to service_role;
grant execute on function public.crm_contact_merge_cards(uuid, uuid) to service_role;
grant execute on function public.crm_merge_contacts(uuid, uuid, uuid, jsonb, jsonb, boolean) to service_role;
revoke all on table public.crm_contact_merges from anon, authenticated;
revoke all on table public.crm_contact_review from anon, authenticated;

do $$ begin
  if not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'crm_contact_merges') then raise exception 'crm_contact_merges missing'; end if;
  if not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'crm_contact_review') then raise exception 'crm_contact_review missing'; end if;
  if not exists (select 1 from pg_proc where proname = 'crm_merge_contacts') then raise exception 'crm_merge_contacts missing'; end if;
  if has_function_privilege('anon', 'public.crm_merge_contacts(uuid, uuid, uuid, jsonb, jsonb, boolean)', 'execute')
     or has_function_privilege('authenticated', 'public.crm_merge_contacts(uuid, uuid, uuid, jsonb, jsonb, boolean)', 'execute') then
    raise exception 'crm_merge_contacts must not be callable by a signed-in browser';
  end if;
end $$;
commit;

-- Tell the API layer the new tables and functions exist (Supabase usually notices by itself; this makes sure).
notify pgrst, 'reload schema';
