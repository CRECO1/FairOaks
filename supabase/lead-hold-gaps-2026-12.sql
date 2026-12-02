-- New-lead hold, gaps (2026-12-02, Zack: "I don't want him to see incoming leads … I want to see the leads first then delegate out").
--
-- supabase/lead-hold.sql hides a held lead's contact, tasks, activity and call log from everyone but the broker.
-- Brian could still see incoming leads through their Prospect deal: one is opened for most inbound leads (crecotx.com
-- forms, Crexi/LoopNet/email leads), and crm_deals had no hold policy, so the deal, with the lead's name, phone and
-- message, showed in Brian's pipeline whenever he was its owner or listed on it. Same for the lead's email logged on
-- that deal (crm_deal_emails).
-- (The app side, a phone alert and call-back task sent to the owner named before the hold, is fixed in src/lib/lead-hold.ts.)
-- Phones are deliberately untouched: Brian stays on the call log (Zack, 2026-12-02).
--
-- Idempotent. Undo: drop policy lead_hold_hide on public.crm_deals; drop policy lead_hold_hide on public.crm_deal_emails;

-- 1. Deals and deal emails on a held lead are the broker's alone. RESTRICTIVE = ANDed with the existing policies.
drop policy if exists lead_hold_hide on public.crm_deals;
create policy lead_hold_hide on public.crm_deals as restrictive for all to authenticated
  using (client_id is null or not public.crm_client_held(client_id) or (select public.crm_is_super_admin()));

drop policy if exists lead_hold_hide on public.crm_deal_emails;
create policy lead_hold_hide on public.crm_deal_emails as restrictive for all to authenticated
  using (client_id is null or not public.crm_client_held(client_id) or (select public.crm_is_super_admin()));

-- 2. Leads already on hold: put their open call-back tasks and their deals with the broker who holds them, so
--    nothing is waiting in someone else's name. Assigning the lead later moves them on as usual.
update public.crm_tasks t
   set assigned_to = c.agent_id, agent_id = c.agent_id
  from public.crm_clients c
 where c.id = t.client_id and c.lead_hold and c.agent_id is not null
   and t.completed_at is null and t.status = 'open'
   and (t.assigned_to is distinct from c.agent_id or t.agent_id is distinct from c.agent_id);

update public.crm_deals d
   set agent_id = c.agent_id, assigned_agent_ids = array[c.agent_id]
  from public.crm_clients c
 where c.id = d.client_id and c.lead_hold and c.agent_id is not null
   and (d.agent_id is distinct from c.agent_id or d.assigned_agent_ids is distinct from array[c.agent_id]);
