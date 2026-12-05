// Server side of the repeat warning: read what this mailbox sent in the last day and ask the pure rule
// (send-threading.ts repeatCheck). Used by the send pipeline itself, the "check only" route the Send button calls before its
// countdown, and the Send later list. Reads only; never sends and never writes.
import { adminClient } from '@/lib/supabase-admin';
import { addrTokens, normSubject, repeatCheck, repeatSentence, REPEAT_WINDOW_MS, type RepeatInfo, type SentRow } from '@/lib/send-threading';

export type RepeatMessage = { recipients: string[]; subject: string; bodyHtml: string };

/** The Gmail address a CRM login sends from, or '' when Gmail is not connected (then there is nothing to compare against). */
export async function mailboxOf(userId: string): Promise<string> {
  const { data } = await adminClient().from('gmail_connections').select('email').eq('user_id', userId).limit(1).maybeSingle();
  return String((data as { email?: string | null } | null)?.email ?? '').trim();
}

/** Who among these recipients already got nearly this email from `mailbox` in the last 24 hours, or null. Throws if the read fails. */
export async function findRepeat(mailbox: string, msg: RepeatMessage, nowMs = Date.now()): Promise<RepeatInfo | null> {
  const want = normSubject(msg.subject), people = new Set(addrTokens(msg.recipients.join(',')));
  if (!mailbox.trim() || !want || !people.size) return null;
  const db = adminClient();
  const since = new Date(nowMs - REPEAT_WINDOW_MS).toISOString();
  const { data, error } = await db.from('crm_deal_emails')
    .select('id, to_email, cc_emails, bcc_emails, subject, body, email_at, created_at')
    .eq('direction', 'sent').eq('from_email', mailbox.trim()).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  const cands = ((data ?? []) as SentRow[])
    .filter(r => normSubject(r.subject ?? '') === want && addrTokens(r.to_email, r.cc_emails, r.bcc_emails).some(a => people.has(a)))
    .slice(0, 12);
  if (!cands.length) return null;
  // The whole HTML (to tell what was typed from the signature and the quoted message) only for the few rows that could match.
  const { data: full } = await db.from('crm_deal_emails').select('id, body_html').in('id', cands.map(r => String(r.id)));
  const html = new Map(((full ?? []) as Array<{ id: string; body_html: string | null }>).map(r => [r.id, r.body_html]));
  return repeatCheck(cands.map(r => ({ ...r, body_html: html.get(String(r.id)) ?? null })), msg, nowMs);
}

/** The 409 body every caller of the send pipeline gets for a repeat. `duplicate` keeps older screens and the Send later job working as before. */
export function repeatAnswer(info: RepeatInfo, nowMs = Date.now()) {
  return {
    error: `${repeatSentence(info, nowMs)} It was not sent again.`,
    code: 'REPEAT' as const,
    repeat: info,
    ...(info.exact ? { duplicate: true } : {}),
  };
}
