/**
 * Who is waiting on whom: open call-backs, texts nobody answered, overdue / due-today tasks and deals gone quiet,
 * tallied per person. One source for the dashboard card (/api/crm/waiting), the owner's team table and the 8 am
 * phone alert, so the three can never disagree. Server-only (reads with the service client). Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ownerFor, zackProfile, type Profile } from '@/lib/call-routing';
import { internalNumbers, otherParty } from '@/lib/call-history';
import { chicagoToday } from '@/lib/chicago-time';
import { isDone, isListCall, ownerId, daysBetween } from '@/lib/tasks-view';
import { isQuietDeal, NO_WAITING, type WaitingCounts } from '@/lib/waiting-rules';

export interface WaitingProfile extends Profile { business_unit?: string | null }
export interface WaitingCall {
  id: string; caller_name: string | null; from_number: string | null; callback_number: string | null; contact_id: string | null;
  deal_id: string | null; started_at: string; follow_up_due: string | null; follow_up_assignee: string | null; summary: string | null; kind: string | null;
}
export interface WaitingText { id: string; conversation_id: string; from_number: string | null; body: string | null; contact_id: string | null; sent_at: string }
export interface WaitingTask { agent_id: string | null; assigned_to: string | null; type: string | null; due_date: string | null; status: string | null; completed_at: string | null; description: string | null; notes: string | null }
export interface WaitingDeal { agent_id: string | null; assigned_agent_ids: string[] | null; stage: string | null; last_touch: string | null }
export interface WaitingContact { id: string; first_name: string | null; last_name: string | null; business_name: string | null; agent_id: string | null; lead_hold: boolean | null }
export interface WaitingData {
  unit: string;
  /** People who work this workspace: its own profiles plus the account owner. */
  profiles: WaitingProfile[];
  calls: WaitingCall[]; texts: WaitingText[]; tasks: WaitingTask[]; deals: WaitingDeal[];
  contacts: Map<string, WaitingContact>;
}
export type WaitingTally = WaitingCounts & { /** Days the longest-waiting caller, texter or overdue task has waited. */ oldestDays: number };

const DAY = 86_400_000;

/** A call-back is waiting from the moment it is due: no due time, or a due time that falls today (Central) or earlier. One chosen for a later day is not waiting yet. */
export function callIsDue(call: Pick<WaitingCall, 'follow_up_due'>, today: string): boolean {
  return !call.follow_up_due || chicagoToday(new Date(call.follow_up_due)) <= today;
}

/**
 * Whose list a call-back is on: its assignee's; an unassigned one is on everyone's (as the dashboard always did).
 * A caller who is a lead still on hold stays with the account owner, whoever the call was assigned to.
 */
export function callIsMine(call: Pick<WaitingCall, 'follow_up_assignee'>, contact: Pick<WaitingContact, 'lead_hold'> | null | undefined, me: string, profiles: Profile[]): boolean {
  if (contact?.lead_hold) return zackProfile(profiles)?.id === me;
  return !call.follow_up_assignee || call.follow_up_assignee === me;
}

/**
 * Who answers a text. Texts carry no owner, so they follow the call rule (ownerFor): the contact's own agent, else
 * whoever the message names, else the owner for his own properties, else the unit default. A lead on hold → the account owner.
 */
export function textOwner(unit: string, text: Pick<WaitingText, 'body'>, contact: Pick<WaitingContact, 'agent_id' | 'lead_hold'> | null | undefined, profiles: Profile[]): string | null {
  if (contact?.lead_hold) return zackProfile(profiles)?.id ?? null;
  return ownerFor({ business_unit: unit, summary: text.body }, contact ?? null, profiles);
}

/** An open task with a date, that is not a call-list call, belongs to its assignee (else the agent it was made for) — the Tasks page's own rules. */
function taskOwner(t: WaitingTask): string | null {
  const like = { title: '', ...t };
  return isDone(like) || !t.due_date || isListCall(like) ? null : ownerId(like);
}

/** Per person: how much is waiting, and for how long. Pure — every time-dependent input is passed in. */
export function tallyWaiting(data: WaitingData, today: string = chicagoToday(), now: number = Date.now()): Map<string, WaitingTally> {
  const out = new Map<string, WaitingTally>();
  for (const p of data.profiles) out.set(p.id, { ...NO_WAITING, oldestDays: 0 });
  const age = (iso: string) => Math.max(0, Math.floor((now - new Date(iso).getTime()) / DAY));
  const bump = (id: string | null | undefined, key: keyof WaitingCounts, days = 0) => {
    const t = id ? out.get(id) : undefined;
    if (!t) return;
    t[key]++;
    if (days > t.oldestDays) t.oldestDays = days;
  };

  for (const c of data.calls) {
    if (!callIsDue(c, today)) continue;
    const contact = c.contact_id ? data.contacts.get(c.contact_id) : null;
    for (const p of data.profiles) if (callIsMine(c, contact, p.id, data.profiles)) bump(p.id, 'callbacks', age(c.started_at));
  }
  for (const t of data.texts) bump(textOwner(data.unit, t, t.contact_id ? data.contacts.get(t.contact_id) : null, data.profiles), 'texts', age(t.sent_at));
  for (const t of data.tasks) {
    const owner = taskOwner(t);
    const due = String(t.due_date ?? '').slice(0, 10);
    if (!owner || due > today) continue;
    if (due === today) bump(owner, 'dueToday');
    else bump(owner, 'overdue', daysBetween(due, today));
  }
  // A deal counts for its agent and for everyone assigned to it, as each of their dashboards shows it. It says how
  // long a deal sat, not how long a person waited, so it does not move "oldest".
  for (const d of data.deals) if (isQuietDeal(d, now)) for (const id of new Set([d.agent_id, ...(d.assigned_agent_ids ?? [])])) bump(id, 'quietDeals');
  return out;
}

/** Everything open in one workspace, read in parallel. Calls between our own lines are left out, as the Calling Log does. */
export async function loadWaiting(db: SupabaseClient, unit: string, today: string = chicagoToday()): Promise<WaitingData> {
  const [calls, texts, tasks, deals, profs, internal] = await Promise.all([
    db.from('crm_call_log').select('id, caller_name, from_number, to_number, direction, callback_number, contact_id, deal_id, started_at, follow_up_due, follow_up_assignee, summary, kind')
      .eq('business_unit', unit).eq('answered_by_bot', false).eq('needs_follow_up', true).is('handled_at', null).order('started_at', { ascending: true }).limit(500),
    db.from('crm_text_messages').select('id, conversation_id, from_number, body, contact_id, sent_at')
      .eq('business_unit', unit).eq('needs_follow_up', true).is('handled_at', null).order('sent_at', { ascending: false }).limit(500),
    // Not narrowed to the workspace: a person's tasks follow them, exactly as their dashboard lists them.
    db.from('crm_tasks').select('agent_id, assigned_to, type, due_date, status, completed_at, description, notes')
      .is('completed_at', null).not('status', 'in', '(done,completed)').lte('due_date', today).limit(5000),
    db.from('crm_deals').select('agent_id, assigned_agent_ids, stage, last_touch').eq('business_unit', unit).not('stage', 'in', '(Closed,Lost)').limit(5000),
    db.from('crm_profiles').select('id, email, first_name, last_name, role, business_unit'),
    internalNumbers(db, unit),
  ]);
  for (const r of [calls, texts, tasks, deals, profs]) if (r.error) throw new Error(`waiting: ${r.error.message}`);

  const callRows = ((calls.data ?? []) as (WaitingCall & { direction: string; to_number: string | null })[]).filter(c => !internal.has(otherParty(c)));
  // Only the newest message of a thread should carry the flag; keep one row per thread even if an old one still does.
  const seen = new Set<string>();
  const textRows = ((texts.data ?? []) as WaitingText[]).filter(t => (seen.has(t.conversation_id) ? false : (seen.add(t.conversation_id), true)));

  const contactIds = [...new Set([...callRows.map(c => c.contact_id), ...textRows.map(t => t.contact_id)].filter(Boolean))] as string[];
  const contacts = new Map<string, WaitingContact>();
  if (contactIds.length) {
    const { data: cs, error } = await db.from('crm_clients').select('id, first_name, last_name, business_name, agent_id, lead_hold').in('id', contactIds);
    if (error) throw new Error(`waiting contacts: ${error.message}`);
    for (const c of (cs ?? []) as WaitingContact[]) contacts.set(c.id, c);
  }
  const profiles = ((profs.data ?? []) as WaitingProfile[]).filter(p => p.business_unit === unit || p.role === 'super_admin');
  return { unit, profiles, calls: callRows, texts: textRows, tasks: (tasks.data ?? []) as WaitingTask[], deals: (deals.data ?? []) as WaitingDeal[], contacts };
}

/** "Jane Doe", else the business, else null (the caller shows the number instead). */
export const contactName = (c: WaitingContact | null | undefined): string | null =>
  c ? (`${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || c.business_name || null) : null;
