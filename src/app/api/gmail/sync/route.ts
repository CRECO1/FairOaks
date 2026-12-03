import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, assertOwnsResource, unauthorized, forbidden } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { decryptToken, encryptToken } from '@/lib/token-crypto';
import { chicagoToday } from '@/lib/chicago-time';
import { extractEmailText, extractEmailHtml } from '@/lib/gmail-body';
import { storeGmailAttachments } from '@/lib/email-attachments';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;

interface GmailConnection {
  access_token: string;
  refresh_token: string;
  expires_at: string;
  email?: string; // stored agent email, if available
}

/** Returns a valid access token + agentEmail for a single GmailConnection row, refreshing if needed. */
async function resolveConnection(conn: GmailConnection, userId: string, anonKey: string, serviceRoleKey: string): Promise<{ accessToken: string; agentEmail: string | null } | null> {
  const expiresAt = new Date(conn.expires_at).getTime();
  let accessToken = decryptToken(conn.access_token);

  if (Date.now() >= expiresAt - 120_000) {
    const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID!,
        client_secret: process.env.GOOGLE_CLIENT_SECRET!,
        refresh_token: decryptToken(conn.refresh_token),
        grant_type: 'refresh_token',
      }),
    });
    const refreshed = await refreshRes.json();
    if (!refreshRes.ok || !refreshed.access_token) return null;
    accessToken = refreshed.access_token;
    const newExpiry = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();
    await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?user_id=eq.${userId}&email=eq.${encodeURIComponent(conn.email ?? '')}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${serviceRoleKey}` },
      body: JSON.stringify({ access_token: encryptToken(accessToken), expires_at: newExpiry, updated_at: new Date().toISOString() }),
    });
  }

  let agentEmail: string | null = conn.email ?? null;
  if (!agentEmail) {
    try {
      const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (profileRes.ok) {
        const profile = await profileRes.json();
        agentEmail = profile.emailAddress ?? null;
      }
    } catch { /* non-fatal */ }
  }

  return { accessToken, agentEmail };
}

/** Returns all valid Gmail connections for a user. */
async function getAllConnections(userId: string, anonKey: string, serviceRoleKey: string): Promise<Array<{ accessToken: string; agentEmail: string | null }>> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?user_id=eq.${userId}&order=created_at.desc`, {
    headers: { 'apikey': anonKey, 'Authorization': `Bearer ${serviceRoleKey}` },
  });
  const rows: GmailConnection[] = await res.json();
  if (!rows || rows.length === 0) return [];
  const results = await Promise.all(rows.map(r => resolveConnection(r, userId, anonKey, serviceRoleKey)));
  return results.filter((r): r is { accessToken: string; agentEmail: string | null } => r !== null);
}

/** How many Gmail connection rows a user has (regardless of token validity). Lets us
 *  tell "never connected" apart from "connected but the token expired/was revoked". */
async function countConnections(userId: string, anonKey: string, serviceRoleKey: string): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?user_id=eq.${userId}&select=id`, {
    headers: { 'apikey': anonKey, 'Authorization': `Bearer ${serviceRoleKey}` },
  });
  const rows = await res.json();
  return Array.isArray(rows) ? rows.length : 0;
}

function decodeBase64(encoded: string): string {
  return Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}

const extractBody = extractEmailText;

function cleanBody(raw: string): string {
  const lines = raw.split('\n');
  const result: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    // Stop at quoted reply blocks
    if (t.startsWith('>')) continue;
    // Stop at "On [date] ... wrote:" reply markers
    if (/^On .{5,120} wrote:$/.test(t)) break;
    // Stop at dividers that typically precede signatures/footers
    if (/^[-_]{3,}/.test(t)) break;
    // Stop at confidentiality/legal disclaimers
    if (/^CONFIDENTIALITY NOTICE/i.test(t)) break;
    if (/^This (e-?mail|message) (message |communication )?(is intended|may contain)/i.test(t)) break;
    // Stop at common signature starters
    if (/^(Thanks,?|Thank you,?|Best,?|Regards,?|Sincerely,?|Cheers,?)$/i.test(t)) {
      result.push(line); // keep the sign-off line
      break;
    }
    result.push(line);
  }
  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function POST(req: NextRequest) {
  try {
    let { dealId, clientId, clientEmail } = await req.json();
    if ((!dealId && !clientId) || !clientEmail) {
      return NextResponse.json({ error: '(dealId or clientId) and clientEmail required' }, { status: 400 });
    }

    const ctx = await getCrmContext(req);
    if (!ctx) return unauthorized();

    // Authorize by DEAL/CONTACT access (workspace + Restricted-deal rules), and then search ONLY THE CALLER'S OWN
    // Gmail. The mailbox used to be the deal owner's, so any teammate could pull the owner's mail through this route;
    // and the address searched came from the request, so a teammate could also type any address (or "gmail.com") and
    // have up to 100 matching messages from that mailbox copied into the deal. Now: own mailbox only, and the address
    // must be one that is actually on the deal's / contact's record.
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if ((dealId && !UUID.test(String(dealId))) || (clientId && !UUID.test(String(clientId)))) {
      return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
    }
    const emailsOf = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\s]+/) : [])
      .map(x => String(x).trim().toLowerCase()).filter(Boolean);
    let knownEmails: string[] = [];
    const extraDealEmails: string[] = []; // other deal contacts: searched, but not valid as the requested address on their own
    if (dealId) {
      const deal = await assertOwnsResource('crm_deals', dealId, ctx, { ownerColumns: ['agent_id'], requireOwner: false });
      if (!deal) return forbidden('You do not have access to this deal');
      const { data: d } = await adminClient().from('crm_deals').select('client_email, client_id, listing_id, additional_contact_ids, business_unit').eq('id', dealId).maybeSingle();
      knownEmails = emailsOf(d?.client_email);
      if (d?.client_id) {
        const { data: c } = await adminClient().from('crm_clients').select('email, extra_emails').eq('id', d.client_id).maybeSingle();
        knownEmails.push(...emailsOf(c?.email), ...emailsOf(c?.extra_emails));
      }
      // Additional contacts added to the deal itself. First in line, ahead of the property folder's people.
      const addl = ((d?.additional_contact_ids ?? []) as string[]).slice(0, 10);
      if (addl.length) {
        const { data: ac } = await adminClient().from('crm_clients').select('email, extra_emails').in('id', addl).eq('business_unit', d!.business_unit);
        for (const c of ac ?? []) extraDealEmails.push(...emailsOf(c.email), ...emailsOf(c.extra_emails));
      }
      // Everyone else on the deal: the contacts linked to its property folder (owner, landlord, attorney, lender…).
      // They are searched too, so the Email Log is the whole deal and not just one person's thread.
      if (d?.listing_id) {
        const { data: lc } = await adminClient().from('crm_listing_contacts').select('crm_clients(email, extra_emails)').eq('listing_id', d.listing_id).limit(25);
        for (const row of (lc ?? []) as unknown as Array<{ crm_clients: { email: string | null; extra_emails: string[] | null } | { email: string | null; extra_emails: string[] | null }[] | null }>) {
          const c = Array.isArray(row.crm_clients) ? row.crm_clients[0] : row.crm_clients;
          if (c) { extraDealEmails.push(...emailsOf(c.email), ...emailsOf(c.extra_emails)); }
        }
      }
    } else {
      const client = await assertOwnsResource('crm_clients', clientId, ctx, { ownerColumns: ['agent_id'], requireOwner: false });
      if (!client) return forbidden('You do not have access to this contact');
      const { data: c } = await adminClient().from('crm_clients').select('email, extra_emails').eq('id', clientId).maybeSingle();
      knownEmails = [...emailsOf(c?.email), ...emailsOf(c?.extra_emails)];
    }
    const wanted = String(clientEmail).trim().toLowerCase();
    if (!/^[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[^\s@<>"',;:()]{2,}$/.test(wanted) || !knownEmails.includes(wanted)) {
      return NextResponse.json({ error: 'That email address is not on this record.' }, { status: 400 });
    }
    clientEmail = wanted;
    const callerId = ctx.userId;

    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

    // The caller's own connected Gmail account(s) only.
    const allConns = await getAllConnections(callerId, anonKey, serviceRoleKey);
    if (allConns.length === 0) {
      // Distinguish "never connected" from "connected but token expired/revoked" so the
      // toast tells the user to reconnect rather than showing a confusing generic error.
      const rawRows = await countConnections(callerId, anonKey, serviceRoleKey);
      return NextResponse.json({
        error: rawRows > 0
          ? 'Gmail connection expired — reconnect your Google account in Settings, then sync again.'
          : 'Gmail not connected',
      }, { status: 401 });
    }

    // The team's own addresses (never searched as a "contact": that would pull in all internal mail).
    const { data: teamRows } = await adminClient().from('crm_profiles').select('email');
    const ownAddrs = new Set<string>([
      ...(teamRows ?? []).map((r: { email: string | null }) => (r.email ?? '').toLowerCase()),
      ...allConns.map(c => (c.agentEmail ?? '').toLowerCase()),
    ].filter(Boolean));
    // The requested address plus (for a deal) the other contacts on it, capped so the Gmail query stays small.
    const ADDR_OK = /^[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[^\s@<>"',;:()]{2,}$/;
    const searchEmails = [...new Set([clientEmail, ...(dealId ? [...knownEmails, ...extraDealEmails] : [])])]
      .filter(a => ADDR_OK.test(a) && (a === clientEmail || !ownAddrs.has(a))).slice(0, 8);

    // Search every connected Gmail account and aggregate message stubs
    const query = encodeURIComponent(searchEmails.map(a => `from:${a} OR to:${a}`).join(' OR '));
    // Map of gmailMsgId → { conn, msgId } so we know which token to use when fetching full message
    const msgConnMap = new Map<string, { accessToken: string; agentEmail: string | null }>();
    for (const conn of allConns) {
      const listRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=100`,
        { headers: { Authorization: `Bearer ${conn.accessToken}` } }
      );
      const listData = await listRes.json();
      for (const msg of listData.messages ?? []) {
        if (!msgConnMap.has(msg.id)) msgConnMap.set(msg.id, conn);
      }
    }

    // Anyone else on the conversation counts too: a colleague who was Cc'd or Bcc'd and answers (even without the
    // contact on the reply) belongs to the same thread, so pull in every message of the threads already on this record.
    const threadScope = dealId ? `deal_id=eq.${dealId}` : `client_id=eq.${clientId}`;
    const threadRows = await (await fetch(
      `${SUPABASE_URL}/rest/v1/crm_deal_emails?${threadScope}&gmail_thread_id=not.is.null&select=gmail_thread_id&order=created_at.desc&limit=30`,
      { headers: { apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}` } },
    )).json().catch(() => []);
    const threadIds = new Set<string>((Array.isArray(threadRows) ? threadRows : []).map((r: { gmail_thread_id?: string }) => r.gmail_thread_id).filter(Boolean) as string[]);
    for (const conn of allConns) {
      for (const tid of threadIds) {
        const tr = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${tid}?format=minimal`, { headers: { Authorization: `Bearer ${conn.accessToken}` } });
        if (!tr.ok) continue;
        for (const m of (await tr.json()).messages ?? []) if (!msgConnMap.has(m.id)) msgConnMap.set(m.id, conn);
      }
    }
    if (msgConnMap.size === 0) return NextResponse.json({ synced: 0 });

    // ownAddrs (above): a message from one of the team's addresses is "sent", from anyone else on the thread "received".

    // Fetch already-synced IDs for this deal/contact to avoid duplicates
    // Check both gmail_message_id (per-account) and rfc_message_id (universal) so two
    // agents syncing the same deal don't create duplicate entries for the same email.
    const scopeFilter = dealId ? `deal_id=eq.${dealId}` : `client_id=eq.${clientId}`;
    const existingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/crm_deal_emails?${scopeFilter}&select=gmail_message_id,rfc_message_id`,
      { headers: { 'apikey': anonKey, 'Authorization': `Bearer ${serviceRoleKey}` } }
    );
    const existing = await existingRes.json();
    const existingMsgIds = new Set(
      (existing || []).map((e: any) => e.gmail_message_id).filter(Boolean)
    );
    const existingRfcIds = new Set(
      (existing || []).map((e: any) => e.rfc_message_id).filter(Boolean)
    );

    let synced = 0;
    let attachmentsStored = 0;
    let latestInboundMs = 0; // newest reply we just pulled in — it settles any "remind me if no reply" task
    for (const [msgId, conn] of msgConnMap) {
      if (existingMsgIds.has(msgId)) continue;
      // rfc_message_id check happens after fetching headers below

      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msgId}?format=full`,
        { headers: { Authorization: `Bearer ${conn.accessToken}` } }
      );
      const msgData = await msgRes.json();
      if (!msgRes.ok) continue;

      const headers = msgData.payload?.headers || [];
      const get = (name: string) => headers.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

      const from = get('From');
      const to = get('To');
      const subject = get('Subject') || '(no subject)';
      const dateStr = get('Date');
      const rfcMsgId = get('Message-ID') || null;
      const body = extractBody(msgData.payload);

      // Skip if another agent already synced this exact email (same rfc_message_id)
      if (rfcMsgId && existingRfcIds.has(rfcMsgId)) continue;

      const fromLower = from.toLowerCase();
      const toLower = to.toLowerCase();
      const ccLower = get('Cc').toLowerCase();

      // Check if the client — or, on a deal, any other contact on it — appears anywhere in From, To, or Cc
      const clientInFrom = searchEmails.some(a => fromLower.includes(a));
      const clientInTo = searchEmails.some(a => toLower.includes(a));
      const clientInCc = searchEmails.some(a => ccLower.includes(a));
      const inKnownThread = !!msgData.threadId && threadIds.has(msgData.threadId);
      if (!clientInFrom && !clientInTo && !clientInCc && !inKnownThread) continue;

      // email_date column is type 'date' — use YYYY-MM-DD only
      const emailDate = chicagoToday(dateStr ? new Date(dateStr) : new Date());
      const fromAddr = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
      const direction = clientInFrom || (fromAddr && !ownAddrs.has(fromAddr)) ? 'received' : 'sent';

      const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/crm_deal_emails`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': anonKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
          'Prefer': 'return=representation',
        },
        body: JSON.stringify({
          gmail_message_id: msgId,
          ...(dealId ? { deal_id: dealId } : {}),
          ...(clientId ? { client_id: clientId } : {}),
          direction,
          mailbox_email: conn.agentEmail,
          from_email: from,
          to_email: to,
          // Everyone else on the message — otherwise a multi-recipient thread reads as one-to-one.
          ...(get('Cc').trim() ? { cc_emails: get('Cc').trim() } : {}),
          // Gmail keeps the Bcc line on the sender's own copy.
          ...(get('Bcc').trim() ? { bcc_emails: get('Bcc').trim() } : {}),
          subject,
          body: cleanBody(body).slice(0, 4000),
          ...(extractEmailHtml(msgData.payload) ? { body_html: extractEmailHtml(msgData.payload) } : {}),
          email_date: emailDate,
          ...(Number(msgData.internalDate) ? { email_at: new Date(Number(msgData.internalDate)).toISOString() } : {}),
          gmail_thread_id: msgData.threadId ?? null,
          rfc_message_id: get('Message-ID') || null,
        }),
      });

      if (insertRes.ok || insertRes.status === 201) {
        synced++;
        // Copy its attachments into the CRM so teammates can open them too (bounded per sync to keep this quick).
        try {
          const ins = await insertRes.json();
          const rowId = Array.isArray(ins) ? ins[0]?.id : ins?.id;
          if (rowId && attachmentsStored < 15) {
            const got = await storeGmailAttachments(rowId, msgId, conn.accessToken, msgData.payload);
            if (got?.length) attachmentsStored++;
          }
        } catch (err) { console.error('[gmail/sync] attachment copy failed', err); }
        if (direction === 'received') latestInboundMs = Math.max(latestInboundMs, Number(msgData.internalDate) || 0);
      }
      else {
        const errText = await insertRes.text();
        console.error(`Failed to insert email ${msgId}:`, errText);
      }
    }

    // They answered: complete this contact's open email follow-up reminders created before that reply.
    if (latestInboundMs > 0) {
      try {
        let reminderClient: string | undefined = clientId;
        if (!reminderClient && dealId) {
          const dr = await fetch(`${SUPABASE_URL}/rest/v1/crm_deals?id=eq.${encodeURIComponent(dealId)}&select=client_id`, { headers: { apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}` } });
          reminderClient = (await dr.json().catch(() => []))?.[0]?.client_id ?? undefined;
        }
        if (reminderClient) await fetch(
          `${SUPABASE_URL}/rest/v1/crm_tasks?client_id=eq.${encodeURIComponent(reminderClient)}&completed_at=is.null&notes=like.${encodeURIComponent('Email follow-up%')}&created_at=lt.${encodeURIComponent(new Date(latestInboundMs).toISOString())}`,
          { method: 'PATCH', headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}`, Prefer: 'return=minimal' }, body: JSON.stringify({ completed_at: new Date().toISOString() }) },
        );
      } catch (e) { console.error('Follow-up auto-complete failed:', e); }
    }

    return NextResponse.json({ synced });
  } catch (err) {
    console.error('Gmail sync error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
