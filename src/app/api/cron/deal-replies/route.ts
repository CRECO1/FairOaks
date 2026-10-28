/**
 * GET /api/cron/deal-replies — every 10 minutes, replies to email the CRM sent land on the card by themselves.
 * Ported from the High Ground CRM (2026-10-28).
 *
 * /api/cron/gmail-replies already files inbox mail from known contacts. This one works from the other end: for
 * every Gmail thread the CRM sent into (tracked, last 30 days) it reads the thread through the mailbox that sent
 * it and files any message from someone else that isn't on the card yet: an assistant or colleague answering
 * for the client, a reply that skipped the inbox (filters, archived), a sender who isn't a contact. Same row
 * shape as gmail-replies, de-duplicated on gmail_message_id / rfc_message_id. A real reply also puts an urgent
 * "answer today" task at the top of the sender's list (lib/email-reply-task.ts); out-of-office replies are
 * logged without one.
 *
 * Auth: Vercel cron (Bearer CRON_SECRET), or a signed-in super admin (?dry=1 previews without writing).
 * Scheduled 5 minutes off gmail-replies so the two never file the same message at the same moment.
 */
import { NextRequest, NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabase-admin';
import { getCrmContext, isSuperAdminRole } from '@/lib/crm-auth';
import { decryptToken, encryptToken } from '@/lib/token-crypto';
import { chicagoToday } from '@/lib/chicago-time';
import { extractBody, cleanBody, isAutoReply } from '@/lib/gmail-parse';
import { replyTask } from '@/lib/email-reply-task';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const LOOKBACK_DAYS = 30;
const MAX_THREADS = 200;
const PARALLEL = 6;
const BUDGET_MS = 45_000;

type Conn = { id: string; user_id: string; gmail_email: string | null; email: string | null; access_token: string; refresh_token: string; expires_at: string };
type Thread = { dealId: string | null; clientId: string | null; from: string };
type Header = { name: string; value: string };

async function authorized(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) return true;
  const ctx = await getCrmContext(req);
  return !!ctx && isSuperAdminRole(ctx.role);
}

async function tokenFor(db: ReturnType<typeof adminClient>, conn: Conn): Promise<string | null> {
  if (Date.now() < new Date(conn.expires_at).getTime() - 120_000) return decryptToken(conn.access_token);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, refresh_token: decryptToken(conn.refresh_token), grant_type: 'refresh_token' }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) return null;
  await db.from('gmail_connections').update({ access_token: encryptToken(data.access_token), expires_at: new Date(Date.now() + data.expires_in * 1000).toISOString(), updated_at: new Date().toISOString() }).eq('id', conn.id);
  return data.access_token as string;
}

const addrOf = (v: string) => (v.match(/<([^>]+)>/)?.[1] ?? v).trim().toLowerCase();
const hdrOf = (headers: Header[], n: string) => headers.find(h => h.name.toLowerCase() === n.toLowerCase())?.value ?? '';

export async function GET(req: NextRequest) {
  if (!(await authorized(req))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const started = Date.now();
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const db = adminClient();
  const since = new Date(Date.now() - LOOKBACK_DAYS * 864e5).toISOString();

  // Threads the CRM sent into, newest first; the latest send in a thread says which mailbox and card it belongs to.
  const { data: sent } = await db.from('crm_deal_emails')
    .select('deal_id, client_id, from_email, gmail_thread_id, created_at')
    .eq('direction', 'sent').eq('tracked', true).not('gmail_thread_id', 'is', null).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(2000);
  const threads = new Map<string, Thread>();
  for (const s of sent ?? []) {
    if (!s.gmail_thread_id || threads.has(s.gmail_thread_id) || (!s.deal_id && !s.client_id) || !s.from_email) continue;
    threads.set(s.gmail_thread_id, { dealId: s.deal_id, clientId: s.client_id, from: addrOf(s.from_email) });
    if (threads.size >= MAX_THREADS) break;
  }
  if (!threads.size) return NextResponse.json({ ok: true, threads: 0, replies: 0 });

  const { data: conns } = await db.from('gmail_connections').select('id, user_id, gmail_email, email, access_token, refresh_token, expires_at');
  const connByAddr = new Map<string, Conn>();
  for (const c of (conns ?? []) as Conn[]) for (const a of [c.gmail_email, c.email]) { const k = (a ?? '').toLowerCase(); if (k && !connByAddr.has(k)) connByAddr.set(k, c); }
  // The team's own addresses (profiles + every connected mailbox) are never "the client replying".
  const { data: team } = await db.from('crm_profiles').select('email');
  const own = new Set<string>([...(team ?? []).map((p: { email: string | null }) => (p.email ?? '').toLowerCase()), ...connByAddr.keys()].filter(Boolean));

  const ids = [...threads.keys()];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data: known } = await db.from('crm_deal_emails').select('gmail_message_id').in('gmail_thread_id', ids.slice(i, i + 100));
    for (const k of known ?? []) if (k.gmail_message_id) seen.add(k.gmail_message_id);
  }

  const tokens = new Map<string, Promise<string | null>>();
  const logged: { thread: string; from: string; auto: boolean; task: boolean }[] = [];
  const errors: string[] = [];
  let read = 0;

  const work = async (threadId: string, t: Thread) => {
    const conn = connByAddr.get(t.from);
    if (!conn) return; // the sender's mailbox isn't connected any more
    if (!tokens.has(conn.id)) tokens.set(conn.id, tokenFor(db, conn).catch(() => null));
    const token = await tokens.get(conn.id);
    if (!token) return;
    const auth = { Authorization: `Bearer ${token}` };
    const meta = ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'Auto-Submitted', 'X-Autoreply', 'X-Autorespond'].map(h => `metadataHeaders=${h}`).join('&');
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=metadata&${meta}`, { headers: auth });
    if (!res.ok) { if (res.status !== 404) errors.push(`thread ${threadId}: ${res.status}`); return; }
    read++;
    const thread = await res.json();
    for (const msg of thread.messages ?? []) {
      if (!msg.id || seen.has(msg.id)) continue;
      const labels: string[] = msg.labelIds ?? [];
      if (labels.includes('SENT') || labels.includes('DRAFT')) continue; // our own copy
      const headers: Header[] = msg.payload?.headers ?? [];
      const from = hdrOf(headers, 'From');
      if (!from || own.has(addrOf(from))) continue;
      seen.add(msg.id);
      const rfc = hdrOf(headers, 'Message-ID') || null;
      if (rfc) { // gmail-replies (or another mailbox) may have filed this exact message already
        const { data: dup } = await db.from('crm_deal_emails').select('id').eq('rfc_message_id', rfc).limit(1);
        if (dup?.length) continue;
      }
      const full = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`, { headers: auth });
      if (!full.ok) continue;
      const m = await full.json();
      const subject = hdrOf(headers, 'Subject') || '(no subject)';
      const auto = isAutoReply(headers, subject);
      const dateStr = hdrOf(headers, 'Date');
      const when = dateStr && !isNaN(Date.parse(dateStr)) ? new Date(dateStr) : new Date(Number(msg.internalDate) || Date.now());
      const body = cleanBody(extractBody(m.payload)).slice(0, 4000);
      if (dry) { logged.push({ thread: threadId, from, auto, task: false }); continue; }

      let clientId = t.clientId;
      if (!clientId && t.dealId) {
        const { data: d } = await db.from('crm_deals').select('client_id').eq('id', t.dealId).maybeSingle();
        clientId = (d?.client_id as string | null) ?? null;
      }
      const { error } = await db.from('crm_deal_emails').insert({
        gmail_message_id: msg.id,
        ...(clientId ? { client_id: clientId } : {}),
        ...(t.dealId ? { deal_id: t.dealId } : {}),
        direction: 'received',
        from_email: from,
        to_email: hdrOf(headers, 'To'),
        ...(hdrOf(headers, 'Cc').trim() ? { cc_emails: hdrOf(headers, 'Cc').trim() } : {}),
        subject,
        body,
        email_date: chicagoToday(when),
        gmail_thread_id: threadId,
        rfc_message_id: rfc,
      });
      if (error) { errors.push(`insert ${msg.id}: ${error.message}`); continue; }

      await db.from('crm_notifications').insert({
        recipient_id: conn.user_id, sender_id: null, type: 'email_reply',
        message: `✉ ${from.replace(/\s*<[^>]+>/, '') || addrOf(from)} replied: ${subject.slice(0, 90)}`,
        entity_type: t.dealId ? 'deal' : 'contact', entity_id: t.dealId ?? clientId,
      });
      const task = await replyTask(db, { threadId, from, body, when, auto });
      // They answered: settle the "remind me if no reply" tasks created before this message (same rule as gmail-replies).
      if (clientId && !auto) {
        await db.from('crm_tasks').update({ completed_at: new Date().toISOString() })
          .eq('client_id', clientId).is('completed_at', null).like('notes', 'Email follow-up%').lt('created_at', when.toISOString());
      }
      logged.push({ thread: threadId, from, auto, task });
    }
  };

  const queue = [...threads.entries()];
  let stopped = false;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (Date.now() - started > BUDGET_MS) { stopped = true; return; }
      try { await work(next[0], next[1]); } catch (e) { errors.push(`${next[0]}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }));

  if (errors.length) console.error('[cron/deal-replies]', errors.slice(0, 10).join(' | '));
  return NextResponse.json({ ok: true, threads: threads.size, read, replies: logged.length, outOfTime: stopped, logged: logged.slice(0, 50), errors: errors.slice(0, 5), dry });
}
