import type { SupabaseClient } from '@supabase/supabase-js';
import { chicagoToday } from '@/lib/chicago-time';

// Urgent tasks raised by what a client does with email the CRM sent (ported from the High Ground CRM,
// 2026-10-28): a reply in the thread ("<client> replied — answer today", /api/cron/deal-replies and
// /api/cron/gmail-replies) and the first real click on a link ("Call <client> — clicked your email",
// /api/track/click). The task goes to whoever sent the email (their connected Gmail), else the deal owner,
// else the contact owner.

const LOOKBACK_DAYS = 30;
const addrOf = (v: string) => (v.match(/<([^>]+)>/)?.[1] ?? v).trim().toLowerCase();

export type SentRef = { deal_id: string | null; client_id: string | null; from_email: string | null; created_at?: string };

/** The latest email the CRM sent (tracked) into this Gmail thread in the last 30 days, if any. */
export async function crmSentInThread(db: SupabaseClient, threadId: string): Promise<SentRef | null> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 864e5).toISOString();
  const { data } = await db.from('crm_deal_emails').select('deal_id, client_id, from_email, created_at')
    .eq('gmail_thread_id', threadId).eq('direction', 'sent').eq('tracked', true).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(1);
  return (data?.[0] as SentRef | undefined) ?? null;
}

type Who = { ownerId: string; clientId: string; dealId: string | null; name: string; businessUnit: string };

/** Who the task is for, which contact it is about, and the name to put on it. */
export async function taskTarget(db: SupabaseClient, ref: SentRef): Promise<Who | null> {
  const { data: deal } = ref.deal_id
    ? await db.from('crm_deals').select('client, client_id, agent_id, business_unit').eq('id', ref.deal_id).maybeSingle()
    : { data: null };
  const clientId = (ref.client_id ?? deal?.client_id ?? null) as string | null;
  if (!clientId) return null;
  const { data: client } = await db.from('crm_clients').select('first_name, last_name, email, agent_id, business_unit').eq('id', clientId).maybeSingle();

  let ownerId: string | null = null;
  const from = ref.from_email ? addrOf(ref.from_email) : '';
  if (from) {
    const { data: byGmail } = await db.from('gmail_connections').select('user_id').eq('gmail_email', from).limit(1);
    ownerId = (byGmail?.[0]?.user_id as string | undefined) ?? null;
    if (!ownerId) {
      const { data: byEmail } = await db.from('gmail_connections').select('user_id').eq('email', from).limit(1);
      ownerId = (byEmail?.[0]?.user_id as string | undefined) ?? null;
    }
  }
  ownerId = ownerId ?? (deal?.agent_id as string | null) ?? (client?.agent_id as string | null) ?? null;
  if (!ownerId) return null;

  const contactName = `${client?.first_name ?? ''} ${client?.last_name ?? ''}`.trim();
  return {
    ownerId, clientId, dealId: ref.deal_id,
    name: (deal?.client as string | undefined) || contactName || (client?.email as string | undefined) || 'Client',
    businessUnit: (deal?.business_unit as string | undefined) ?? (client?.business_unit as string | undefined) ?? 'commercial',
  };
}

/** Insert an urgent, due-today task, unless the same one is already open for this contact. */
export async function urgentTask(db: SupabaseClient, who: Who, t: { title: string; type: 'call' | 'follow_up'; notes: string }): Promise<boolean> {
  const title = t.title.slice(0, 200);
  const { data: open } = await db.from('crm_tasks').select('id, status').eq('client_id', who.clientId).eq('title', title)
    .is('completed_at', null).limit(5);
  if ((open ?? []).some(r => r.status !== 'done')) return false;
  const { error } = await db.from('crm_tasks').insert([{
    client_id: who.clientId, ...(who.dealId ? { deal_id: who.dealId } : {}),
    title, type: t.type, notes: t.notes, status: 'open', priority: 'urgent', due_date: chicagoToday(),
    agent_id: who.ownerId, assigned_to: who.ownerId, created_by: who.ownerId, business_unit: who.businessUnit,
  }]);
  if (error) { console.error('[email-reply-task] task insert failed:', error.message); return false; }
  return true;
}

/**
 * A client answered email the CRM sent: an urgent "answer today" task for the sender. Auto-replies and
 * threads the CRM never sent into get nothing. Never throws.
 */
export async function replyTask(db: SupabaseClient, m: { threadId: string | null; from: string; body: string; when: Date; auto: boolean }): Promise<boolean> {
  try {
    if (!m.threadId || m.auto) return false;
    const ref = await crmSentInThread(db, m.threadId);
    // Only an answer that came after our email (a catch-up run can file older messages in the same thread).
    if (!ref || (ref.created_at && m.when.getTime() < Date.parse(ref.created_at))) return false;
    const who = await taskTarget(db, ref);
    if (!who) return false;
    const time = m.when.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
    return await urgentTask(db, who, {
      title: `${who.name} replied — answer today`, type: 'follow_up',
      notes: `✉️ REPLY ${time} from ${m.from}: "${m.body.replace(/\s+/g, ' ').slice(0, 300)}"\n\nIt's on the ${who.dealId ? 'deal' : 'contact'} card's email thread. Reply from there.`,
    });
  } catch (e) {
    console.error('[email-reply-task] reply task failed:', e);
    return false;
  }
}
