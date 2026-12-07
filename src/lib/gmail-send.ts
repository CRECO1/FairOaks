import { userRateLimit } from '@/lib/user-ratelimit';
import { htmlToText } from '@/lib/html-text';
import { storeOutgoingAttachments, EMAIL_ATTACH_BUCKET } from '@/lib/email-attachments';
import { resolveCrmAttachments, CRM_ATTACH_KINDS, EMAIL_ATT_ID, GMAIL_ATT_ID, UPLOAD_ID, type CrmAttachKind } from '@/lib/crm-attachments';
import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, assertOwnsResource, unauthorized, forbidden, notFound, type CrmContext } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { decryptToken, encryptToken } from '@/lib/token-crypto';
import { createClient } from '@supabase/supabase-js';
import { resolveSignature, withBodyStyle, withSignature } from '@/lib/agent-signature';
import { chicagoToday } from '@/lib/chicago-time';
import { attachmentParam, encodeHeader, formatAddress, plainAddress, stripLineBreaks } from '@/lib/mime-header';
import { plainAddr, pickPriorCopy, type Prior, type RepeatInfo } from '@/lib/send-threading';
import { findRepeat, repeatAnswer } from '@/lib/send-repeat';
import { claimForSend, finishClaim, releaseClaim, type Claim } from '@/lib/draft-guard-server';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIME_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;
const MESSAGE_ID_RE = /^<[^<>\s]+>$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_B64 = 20_000_000;   // per file, base64 chars (~15 MB)
const MAX_TOTAL_B64 = 24_000_000;        // all files together: ~18 MB of files, which encodes to just under Gmail's 25 MB message limit (the old 33M let ~25 MB of files through, ~34 MB once encoded)

const tooLarge = (single: boolean) => single ? 'A file is over 15 MB — too large to email. Share a link instead.' : 'The attachments add up to more than 18 MB — mail servers won’t deliver that. Remove one, send it in a second email, or share a link.';

interface GmailConnection {
  id: string;
  access_token: string;
  refresh_token: string;
  expires_at: string;
  email?: string;
}

async function getValidConnection(
  userId: string,
  anonKey: string,
  serviceRoleKey: string
): Promise<{ accessToken: string; agentEmail: string | null } | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?user_id=eq.${encodeURIComponent(userId)}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}` },
  });
  const rows: GmailConnection[] = await res.json();
  if (!rows || rows.length === 0) return null;

  const conn = rows[0];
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

    // Scoped to the exact row we read: a user can hold several Gmail connections, and patching by
    // user_id alone wrote this account's token over all of them.
    await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?id=eq.${encodeURIComponent(conn.id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        apikey: anonKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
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
        if (agentEmail) {
          await fetch(`${SUPABASE_URL}/rest/v1/gmail_connections?id=eq.${encodeURIComponent(conn.id)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              apikey: anonKey,
              Authorization: `Bearer ${serviceRoleKey}`,
            },
            body: JSON.stringify({ email: agentEmail }),
          });
        }
      }
    } catch {
      // non-fatal
    }
  }

  return { accessToken, agentEmail };
}

interface Attachment {
  name: string;
  mimeType: string;
  data: string; // base64
}

function buildMimeEmail(headers: string[], htmlBody: string, attachments: Attachment[]): string {
  if (!attachments.length) {
    return [...headers, '', htmlBody].join('\r\n');
  }

  const boundary = `==boundary_${crypto.randomUUID().replace(/-/g, '')}`;

  // Replace Content-Type header with multipart/mixed
  const baseHeaders = headers.filter(h => !h.toLowerCase().startsWith('content-type:'));
  baseHeaders.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts: string[] = [
    ...baseHeaders,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    htmlBody,
  ];

  for (const att of attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; ${attachmentParam('name', att.name)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${attachmentParam('filename', att.name)}`,
      '',
      // chunk base64 into 76-char lines per RFC 2045
      att.data.match(/.{1,76}/g)?.join('\r\n') ?? att.data,
    );
  }

  parts.push(`--${boundary}--`);
  return parts.join('\r\n');
}

// A 400 from the send pipeline: log the reason (Vercel logs only keep the status code) so "why won't it send" can be answered later.
const bad = (error: string) => { console.warn('[gmail/send] 400:', error); return NextResponse.json({ error }, { status: 400 }); };

// The whole send pipeline. The /api/gmail/send route calls it with the signed-in caller's request; the scheduled-send cron
// calls it with a stored request and the agent's context (so a scheduled email goes through exactly the same path).
export async function handleSend(req: Request, presetCtx?: CrmContext | null) {
  try {
    // Auth first, before the body is even inspected: an anonymous caller should get
    // 401, not a 400 telling them which fields this endpoint wants.
    //
    // getCrmUser(req), not getCrmUser(): the copilot calls this route server-to-server
    // with the agent's Bearer token and no cookies, so the cookie-only form could never
    // authenticate it — send_email failed with a misleading "connect Gmail in Settings".
    const ctx = presetCtx ?? await getCrmContext(req as NextRequest);
    if (!ctx) return unauthorized();
    // Direct sends (the composer, Copilot, document email) are capped per login so a stolen session or a rogue login can't mass-mail from
    // the brand. Scheduled sends arrive with a preset context and are already bounded by the 50-pending cap.
    if (!presetCtx && !(await userRateLimit('gmail-send', ctx.userId, 150, '1 h')).success) return NextResponse.json({ error: 'Too many emails this hour. Try again later.' }, { status: 429 });
    const caller = { id: ctx.userId };

    const { userId, dealId, clientId: clientIdIn, to: toRaw, cc: ccRaw, bcc: bccRaw, toName, resolveClient, individual: individualRaw, subject, body, agentName, ccAgentIds, threadId: threadIdRaw, inReplyTo: inReplyToRaw, attachments, crmAttachments, followUpDays: followUpRaw, confirmRepeat, draftKey: draftKeyRaw, draftRev: draftRevRaw } = await req.json();
    // The saved draft this email was written in, and which version of it (the email window sends both). Used only to make sure the
    // same version cannot go out twice and to remove the draft once it has gone: see the claim just before the send.
    const draftKey = typeof draftKeyRaw === 'string' && draftKeyRaw.length > 0 && draftKeyRaw.length <= 200 ? draftKeyRaw : null;
    const draftRev = typeof draftRevRaw === 'number' && Number.isSafeInteger(draftRevRaw) && draftRevRaw > 0 ? draftRevRaw : null;
    let clientId: string | undefined = clientIdIn;
    // One group email: any number of To and Cc people on the same message, so everyone
    // sees the thread and can reply-all. Per-person open tracking isn't possible then —
    // the single pixel can't say which recipient loaded it.
    const EMAIL_RE = /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/;
    const addrList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/))
      .map(plainAddress).filter(Boolean);
    const toList = addrList(toRaw);
    const ccList = addrList(ccRaw).filter(a => !toList.some(t => t.toLowerCase() === a.toLowerCase()));
    const bccList = addrList(bccRaw).filter(a => !toList.some(t => t.toLowerCase() === a.toLowerCase()) && !ccList.some(c => c.toLowerCase() === a.toLowerCase()));
    const badAddr = [...toList, ...ccList, ...bccList].find(a => !EMAIL_RE.test(a));
    if (badAddr) return bad(`"${badAddr}" isn't a valid email address`);
    if (toList.length + ccList.length + bccList.length > 20) return bad('Too many recipients (20 max)');
    const to = toList.join(', ');
    // resolveClient: "write to anyone" from the global Compose window — link the email to the matching CRM
    // contact (or make one) so it is still logged, tracked and shows on that contact's card.
    if (!userId || (!dealId && !clientId && resolveClient !== true) || !to || !subject || !body) {
      return bad(`userId, (dealId or clientId), to, subject, body are required (missing: ${[!userId && 'userId', !dealId && !clientId && resolveClient !== true && 'dealId/clientId', !to && 'to', !subject && 'subject', !body && 'body'].filter(Boolean).join(', ')})`);
    }
    if (caller.id !== userId) return forbidden('Cannot access another user\'s Gmail connection');

    if (!dealId && !clientId && resolveClient === true) {
      const db = adminClient();
      const wanted = toList.map(a => a.toLowerCase());
      const { data: found } = await db.from('crm_clients').select('id, email, business_unit').in('email', wanted).limit(20);
      const visible = (found ?? []).filter(r => ctx.role === 'admin' || ctx.role === 'super_admin' || !ctx.businessUnit || r.business_unit === ctx.businessUnit);
      const hit = wanted.map(w => visible.find(r => (r.email ?? '').toLowerCase() === w)).find(Boolean);
      if (hit) {
        clientId = hit.id as string;
      } else {
        const display = (typeof toName === 'string' && toName.trim()) || toList[0].split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase());
        const parts = display.trim().split(/\s+/);
        const { data: made, error: madeErr } = await db.from('crm_clients').insert([{
          first_name: parts[0] ?? display, last_name: parts.slice(1).join(' '), email: toList[0].toLowerCase(), phone: '',
          type: 'Other', notes: '', agent_id: userId, assigned_agent_ids: [], lead_source: 'Emailed from the CRM',
          prospect_status: 'new', business_unit: ctx.businessUnit ?? 'commercial', tags: [], unsubscribe_token: crypto.randomUUID(),
        }]).select('id').single();
        if (madeErr || !made) {
          console.error('[gmail/send] could not create a contact for', toList[0], madeErr?.message);
          return NextResponse.json({ error: 'Could not file this email under a contact. Try sending it from a contact or deal card.' }, { status: 500 });
        }
        clientId = made.id as string;
      }
    }

    // dealId / clientId go into a service-role REST URL and onto the logged row: they must be real UUIDs,
    // and the deal / client must be in the caller's workspace (and the deal visible to them).
    if (dealId && (typeof dealId !== 'string' || !UUID_RE.test(dealId))) return bad('dealId is invalid');
    if (clientId && (typeof clientId !== 'string' || !UUID_RE.test(clientId))) return bad('clientId is invalid');
    if (dealId && !(await assertOwnsResource('crm_deals', dealId, ctx))) return notFound('Deal not found');
    if (clientId && !(await assertOwnsResource('crm_clients', clientId, ctx))) return notFound('Client not found');

    // Threading headers come from the client: keep only well-formed Message-IDs (no whitespace or CR/LF,
    // so a crafted value can't add a Bcc: or other header).
    const refIds = (Array.isArray(inReplyToRaw) ? inReplyToRaw.map(String) : typeof inReplyToRaw === 'string' ? stripLineBreaks(inReplyToRaw).split(/\s+/) : [])
      .filter(Boolean).slice(0, 20)
      .map(id => (/^[^<>\s]+$/.test(id) ? `<${id}>` : id))
      .filter(id => MESSAGE_ID_RE.test(id) && id.length <= 998);
    const inReplyTo = refIds.length ? refIds[refIds.length - 1] : '';
    const threadId = typeof threadIdRaw === 'string' && /^[\w-]{1,64}$/.test(threadIdRaw) ? threadIdRaw : undefined;

    // Attachments: validated type, base64 payload, capped size. Names are stripped of line breaks
    // (attachmentParam also quotes them).
    if (attachments !== undefined && attachments !== null && !Array.isArray(attachments)) return bad('attachments is invalid');
    if (Array.isArray(attachments) && attachments.length > MAX_ATTACHMENTS) return bad(`Too many attachments (${MAX_ATTACHMENTS} max)`);
    const attList: Attachment[] = [];
    const uploadPaths: string[] = []; // big files uploaded straight to storage for this email: cleared once it has gone out
    let totalB64 = 0;
    for (const a of (Array.isArray(attachments) ? attachments : []) as Partial<Attachment>[]) {
      const data = typeof a?.data === 'string' ? a.data.replace(/\s+/g, '') : '';
      if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) return bad('An attachment is not valid base64 data');
      totalB64 += data.length;
      if (data.length > MAX_ATTACHMENT_B64 || totalB64 > MAX_TOTAL_B64) return NextResponse.json({ error: tooLarge(data.length > MAX_ATTACHMENT_B64) }, { status: 413 });
      attList.push({
        name: stripLineBreaks(String(a?.name ?? 'attachment')).slice(0, 255) || 'attachment',
        mimeType: typeof a?.mimeType === 'string' && MIME_TYPE_RE.test(a.mimeType) ? a.mimeType : 'application/octet-stream',
        data,
      });
    }

    // Documents picked from a deal's Docs tab ("Attach from the CRM") are attached here, server-side — each one is
    // authorized by its deal. They share the same count and size caps as uploaded files.
    // The property whose flyer is attached (if any): the logged email is filed against it so it flows to that property's Prospects list and tracker.
    let linkedListingId: string | null = null;
    if (crmAttachments !== undefined && crmAttachments !== null) {
      if (!Array.isArray(crmAttachments)) return bad('crmAttachments is invalid');
      const refs = (crmAttachments as Array<{ kind?: unknown; id?: unknown }>)
        .filter(r => typeof r?.id === 'string' && (CRM_ATTACH_KINDS as string[]).includes(String(r?.kind)) && (r.kind === 'email_att' ? EMAIL_ATT_ID.test(r.id) : r.kind === 'gmail_att' ? GMAIL_ATT_ID.test(r.id) : r.kind === 'upload' ? UPLOAD_ID.test(r.id) : UUID_RE.test(r.id)))
        .map(r => ({ kind: r.kind as CrmAttachKind, id: r.id as string }));
      if (refs.length !== crmAttachments.length) return bad(`crmAttachments is invalid (${crmAttachments.length - refs.length} of ${crmAttachments.length} rejected; kinds: ${(crmAttachments as Array<{ kind?: unknown }>).map(r => String(r?.kind)).join(',')})`);
      if (attList.length + refs.length > MAX_ATTACHMENTS) return bad(`Too many attachments (${MAX_ATTACHMENTS} max)`);
      for (const r of refs) if (r.kind === 'upload') uploadPaths.push(r.id);
      if (refs.length) {
        const got = await resolveCrmAttachments(refs, ctx);
        if (!got.ok) return NextResponse.json({ error: got.error }, { status: got.status });
        linkedListingId = refs.find(r => r.kind === 'listing_flyer')?.id ?? null;   // resolved above, so the caller may open this property
        for (const f of got.files) {
          totalB64 += f.data.length;
          if (f.data.length > MAX_ATTACHMENT_B64 || totalB64 > MAX_TOTAL_B64) return NextResponse.json({ error: tooLarge(f.data.length > MAX_ATTACHMENT_B64) }, { status: 413 });
          attList.push({ name: stripLineBreaks(f.name).slice(0, 255) || 'attachment', mimeType: MIME_TYPE_RE.test(f.mimeType) ? f.mimeType : 'application/octet-stream', data: f.data });
        }
      }
    }

    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

    const connection = await getValidConnection(userId, anonKey, serviceRoleKey);
    if (!connection) return NextResponse.json({ error: 'Gmail not connected' }, { status: 401 });
    const { accessToken, agentEmail } = connection;

    const gmailEmail = agentEmail ?? '';
    const trackingId = crypto.randomUUID();

    // Prefix subject with Re: if replying and not already prefixed.
    const finalSubject = inReplyTo && !subject.startsWith('Re:') ? `Re: ${subject}` : subject;

    // Repeat guard: has any of these people already had nearly this email from this mailbox in the last 24 hours (same subject,
    // mostly the same wording), or the identical one in the last 10 minutes? Then it is not sent, and the answer says who got it and
    // when. The one way through is the person's own "Send again", which quotes the earlier email it was shown (`confirmRepeat`), so a
    // yes for one repeat cannot wave through a later one. Copilot, Matchmaker and the Send later job never send that, so for them a
    // repeat simply does not go. It looks at everything this mailbox sent, not just this card. If the lookup itself fails the email
    // still goes: a database hiccup must not stop all mail.
    let overridden: RepeatInfo | null = null;
    if (gmailEmail) {
      let repeat: RepeatInfo | null = null;
      try { repeat = await findRepeat(gmailEmail, { recipients: [...toList, ...ccList, ...bccList], subject: finalSubject, bodyHtml: String(body) }); }
      catch (e) { console.error('[gmail/send] repeat check failed, sending anyway:', e instanceof Error ? e.message : e); }
      if (repeat && confirmRepeat !== repeat.token) return NextResponse.json(repeatAnswer(repeat), { status: 409 });
      overridden = repeat;
    }

    // Look up CC agent emails (exclude the sender)
    let ccEmails: string[] = [];
    if (ccAgentIds?.length) {
      // Validate each ID is a well-formed UUID before interpolating into URL
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const ids = (ccAgentIds as string[])
        .filter(id => id !== userId && UUID_RE.test(id));
      if (ids.length) {
        const profilesRes = await fetch(
          `${SUPABASE_URL}/rest/v1/crm_profiles?id=in.(${ids.join(',')})&select=email${ctx.role !== 'admin' && ctx.role !== 'super_admin' && ctx.businessUnit ? `&business_unit=eq.${encodeURIComponent(ctx.businessUnit)}` : ''}`,   // staff in the sender's own workspace only
          { headers: { apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}` } }
        );
        const profiles: { email: string }[] = await profilesRes.json();
        ccEmails = profiles.map(p => p.email).filter(Boolean);
      }
    }

    // The compose box appends the signature itself; Copilot and other API callers don't.
    // withSignature() is a no-op when it's already there. Stored/guarded text stays `body`.
    const sigDb = createClient(SUPABASE_URL, serviceRoleKey);
    const outBody = withSignature(body, await resolveSignature(sigDb, { agentId: userId }));

    // The display name is the caller's own CRM profile name, never a body value (it could spoof anyone).
    const { data: prof } = await sigDb.from('crm_profiles').select('first_name, last_name').eq('id', userId).maybeSingle();
    const profileName = `${prof?.first_name ?? ''} ${prof?.last_name ?? ''}`.trim();
    const fromLine = formatAddress(profileName || (typeof agentName === 'string' ? agentName : ''), gmailEmail);
    const plainBody = htmlToText(body).slice(0, 4000);
    const emailDate = chicagoToday();

    // One Gmail send + one logged row. Each copy carries its OWN tracking id, so a copy
    // addressed to a single person makes an open attributable to that person.
    // Threading for ONE copy. Default = what the composer sent (a reply opened on a thread). A person who already has an earlier copy of
    // this conversation from us gets THEIR OWN thread instead, so a follow-up always lands with the email it follows.
    type CopyThread = { threadId?: string; inReplyTo: string; refIds: string[]; auto: boolean };
    const sendCopy = async (opts: { toHeader: string; ccHeader?: string; bccHeader?: string; replyTo?: string; note?: string; tid: string; thread?: CopyThread }) => {
      const th: CopyThread = opts.thread ?? { threadId, inReplyTo, refIds, auto: false };
      // An automatically threaded copy keeps the subject exactly as typed; an explicit reply gets "Re:" as before.
      const copySubject = th.auto ? subject : finalSubject;
      const pixel = `<img src="https://www.fairoaksrealtygroup.com/api/track/open?id=${opts.tid}" width="1" height="1" style="display:none" />`;
      const html = `${withBodyStyle(`${opts.note ?? ''}${outBody}`)}${pixel}`;
      const headerLines = [
        `From: ${fromLine}`,
        `To: ${opts.toHeader}`,
        ...(opts.ccHeader ? [`Cc: ${opts.ccHeader}`] : []),
        ...(opts.bccHeader ? [`Bcc: ${opts.bccHeader}`] : []),
        ...(opts.replyTo ? [`Reply-To: ${opts.replyTo}`] : []),
        `Subject: ${encodeHeader(copySubject)}`,
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=utf-8',
        ...(th.inReplyTo ? [`In-Reply-To: ${th.inReplyTo}`, `References: ${th.refIds.join(' ')}`] : []),
      ];
      const encoded = Buffer.from(buildMimeEmail(headerLines, html, attList)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const sendBody: Record<string, string> = { raw: encoded };
      if (th.threadId) sendBody.threadId = th.threadId;
      const postSend = () => fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(sendBody),
      });
      let sendRes = await postSend();
      // Deal emails are shared across the team, so a reply can carry a threadId that lives in ANOTHER
      // agent's mailbox. Gmail answers that with 404 "Requested entity was not found." Retry as a fresh
      // message; In-Reply-To/References still thread it for the recipient.
      if (sendRes.status === 404 && sendBody.threadId) {
        delete sendBody.threadId;
        sendRes = await postSend();
      }
      const sendData = await sendRes.json();
      if (sendRes.ok) wentOut++;   // from here on this email exists in the recipient's inbox, whatever happens to the bookkeeping below
      if (sendRes.ok && sendBody.threadId && sendData.threadId && sendData.threadId !== sendBody.threadId) {
        console.warn('[gmail/send] Gmail started a new thread instead of joining the requested one', { requested: sendBody.threadId, got: sendData.threadId, auto: th.auto });
      }
      if (!sendRes.ok) {
        console.error('Gmail send failed', sendRes.status, JSON.stringify(sendData.error ?? sendData), { userId, hadThread: !!threadId });
        throw new Error(sendData.error?.message ?? 'Gmail send failed');
      }
      // Gmail assigns the Message-ID: keep it so a follow-up to this email (not just to a received one)
      // threads for the recipient too (In-Reply-To / References).
      let sentMessageId: string | null = null;
      try {
        const meta = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${sendData.id}?format=metadata&metadataHeaders=Message-ID`, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (meta.ok) sentMessageId = ((await meta.json()).payload?.headers ?? []).find((h: { name: string }) => h.name.toLowerCase() === 'message-id')?.value ?? null;
      } catch { /* threading still works by Gmail thread id */ }
      const copyAddr = (opts.toHeader.match(/<([^>]+)>/)?.[1] ?? opts.toHeader).toLowerCase();
      const rowClient = (individual ? copyClient.get(copyAddr) : undefined) ?? clientId;
      const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/crm_deal_emails`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}`, Prefer: 'return=representation' },
        body: JSON.stringify({
          ...(dealId ? { deal_id: dealId } : {}),
          ...(linkedListingId ? { listing_id: linkedListingId } : {}),
          // A separately-sent copy is filed on ITS recipient's own contact (so their card shows their copy and opens, and the
          // Gmail sync doesn't log the same message a second time there); everything else stays on the sending card.
          ...(rowClient ? { client_id: rowClient } : {}),
          direction: 'sent',
          from_email: gmailEmail,
          to_email: opts.toHeader,
          subject: copySubject,
          body: plainBody,
          // The email exactly as sent (no tracking pixel) so every teammate who can open this row sees what the recipient got.
          body_html: `${opts.note ?? ''}${outBody}`.slice(0, 200_000),
          email_date: emailDate,
          email_at: new Date().toISOString(),
          gmail_message_id: sendData.id,
          tracking_id: opts.tid,
          tracked: true, // carries the pixel above (Gmail-synced rows get a default tracking_id but no pixel)
          gmail_thread_id: sendData.threadId ?? sendBody.threadId ?? null, // the thread Gmail really used (it silently starts a new one when it cannot join the requested one)
          ...(sentMessageId ? { rfc_message_id: sentMessageId } : {}),
          ...(opts.ccHeader ? { cc_emails: opts.ccHeader } : {}),
          ...(opts.bccHeader ? { bcc_emails: opts.bccHeader } : {}),
        }),
      });
      if (!insertRes.ok) {
        const errText = await insertRes.text();
        console.error('Failed to insert sent email:', errText);
        throw new Error('Email sent but failed to log: ' + errText);
      }
      const inserted = await insertRes.json();
      const rowId = Array.isArray(inserted) ? inserted[0]?.id : inserted?.id;
      // Keep what we attached on the row so everyone on the deal sees (and can open) it, not just this mailbox.
      if (rowId) await storeOutgoingAttachments(rowId, attList).catch(err => console.error('[gmail/send] attachment copy failed', err));
      return rowId;
    };

    // Individual copies (per-person open tracking): everyone gets their own message, but
    // Reply-To lists the whole group + you, so Reply / Reply-all still reaches everybody.
    const everyone = [...toList, ...ccList];
    // A Bcc can't ride along with separate per-person copies (each copy would expose who else got one), so Bcc means one shared message.
    const individual = individualRaw === true && everyone.length > 1 && bccList.length === 0;
    // Which CRM contact each separate copy belongs to (by address, same business unit as the sender).
    const copyClient = new Map<string, string>();
    if (individual) {
      try {
        const wanted = everyone.map(a => (a.match(/<([^>]+)>/)?.[1] ?? a).toLowerCase());
        const { data: found } = await sigDb.from('crm_clients').select('id, email, business_unit').in('email', wanted).limit(40);
        for (const r of found ?? []) {
          if (!(ctx.role === 'admin' || ctx.role === 'super_admin' || !ctx.businessUnit || r.business_unit === ctx.businessUnit)) continue;
          const k = String(r.email ?? '').toLowerCase();
          if (k && !copyClient.has(k)) copyClient.set(k, r.id as string);
        }
      } catch { /* every copy simply stays on the sending card */ }
    }
    // Follow-ups stay in each person's own Gmail thread: find this mailbox's earlier email to each recipient with the same subject (last 60 days).
    // Used for separate copies, and for a single recipient when the composer did not say which thread this belongs to (a saved draft, a contact card).
    const priors = new Map<string, Prior>();
    if (individual || (toList.length === 1 && ccList.length === 0 && !threadId)) {
      try {
        const since60 = new Date(Date.now() - 60 * 86_400_000).toISOString();
        await Promise.all(everyone.slice(0, 8).map(async a => {
          const addr = plainAddr(a);
          if (!addr) return;
          const r = await fetch(
            `${SUPABASE_URL}/rest/v1/crm_deal_emails?from_email=eq.${encodeURIComponent(gmailEmail)}&direction=eq.sent&to_email=ilike.${encodeURIComponent(`*${addr}*`)}&email_at=gte.${since60}&gmail_thread_id=not.is.null&rfc_message_id=not.is.null&select=to_email,subject,gmail_thread_id,rfc_message_id,email_at&order=email_at.desc&limit=60`,
            { headers: { apikey: anonKey, Authorization: `Bearer ${serviceRoleKey}` } },
          );
          const rows = await r.json().catch(() => []);
          const hit = Array.isArray(rows) ? pickPriorCopy(rows, subject, addr) : null;
          if (hit) priors.set(addr, hit);
        }));
      } catch { /* threading simply stays as the composer sent it */ }
    }
    const threadFor = (addr: string): CopyThread | undefined => {
      const pr = priors.get(plainAddr(addr));
      return pr ? { threadId: pr.threadId, inReplyTo: pr.rfcId, refIds: [pr.rfcId], auto: true } : undefined;
    };
    // Draft guard: mark this exact version of the draft as "being sent" before anything goes. Only one sender can hold that mark, so a
    // second window showing the same draft cannot send it too, and a window whose copy is out of date is told so instead of sending
    // old wording. Nothing between here and the send below may return early.
    let claim: Claim | null = null;
    let wentOut = 0;
    if (draftKey && draftRev !== null) {
      let c: Awaited<ReturnType<typeof claimForSend>>;
      try { c = await claimForSend(adminClient(), userId, draftKey, draftRev); }
      catch (e) {
        // Unlike the repeat check above, this one fails closed: if the draft's state cannot be read, nothing has been sent yet and trying again is free.
        console.error('[gmail/send] draft claim failed, not sending:', e instanceof Error ? e.message : e);
        return NextResponse.json({ error: 'Could not check this draft just now, so nothing was sent. Try again in a moment.' }, { status: 503 });
      }
      if (!c.ok) return NextResponse.json({ error: c.error, code: c.code, at: c.at, how: c.how, rev: c.rev }, { status: 409 });
      claim = c.claim;
    }
    let emailId: string | undefined;
    try {
      if (individual) {
        const replyAll = Array.from(new Set([...everyone, gmailEmail].filter(Boolean))).join(', ');
        const note = `<div style="font-size:12px;color:#6b7280;margin-bottom:14px">Sent to ${everyone.map(a => a.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join(', ')} — reply to include everyone.</div>`;
        for (let k = 0; k < everyone.length; k++) {
          const id = await sendCopy({ toHeader: everyone[k], replyTo: replyAll, note, tid: k === 0 ? trackingId : crypto.randomUUID(), thread: threadFor(everyone[k]) });
          if (k === 0) emailId = id;
        }
      } else {
        emailId = await sendCopy({ toHeader: to, ccHeader: ccList.length ? ccList.join(', ') : undefined, bccHeader: bccList.length ? bccList.join(', ') : undefined, tid: trackingId, thread: toList.length === 1 && ccList.length === 0 ? threadFor(to) : undefined });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Gmail send failed';
      // Nothing went: the draft is handed back so it can be tried again. Something did go (one of several separate copies, or the email
      // itself with only its filing failing): the draft counts as sent, so no window can send it again without being told.
      if (claim) { if (wentOut === 0) await releaseClaim(adminClient(), claim); else await finishClaim(adminClient(), claim, 'sent'); }
      return NextResponse.json({ error: wentOut ? `${msg}. Part of this email already went out: check your Sent folder before sending it again.` : msg, ...(wentOut ? { code: 'DRAFT_UNKNOWN', at: new Date().toISOString() } : {}) }, { status: 500 });
    }
    // It is out. Settle the draft first, before any of the bookkeeping below can fail.
    if (claim) await finishClaim(adminClient(), claim, 'sent');

    // "Send again" on a repeat warning is on the audited trail: who, how many people, which earlier email. Never the text.
    if (overridden) {
      // Loaded here, not at the top: the audit module is server-only, and this file is also loaded by plain test scripts.
      const { writeAuditLog } = await import('@/lib/audit');
      await writeAuditLog({
        actorId: userId, action: 'email_repeat_override', targetType: 'email', targetId: emailId,
        metadata: { earlier_email: overridden.token, earlier_at: overridden.at, people: overridden.who.length, exact: overridden.exact, recipients: toList.length + ccList.length + bccList.length },
        req: presetCtx ? undefined : (req as NextRequest),
      });
    }

    // Separate copy to the CC'd agents — NO tracking pixel so only the client's open counts.
    if (ccEmails.length) {
      const ccNoticeBody = `
        <div style="background:#f3f4f6;border-left:4px solid #c9922c;padding:10px 16px;margin-bottom:20px;font-family:sans-serif;font-size:13px;color:#374151;">
          <strong>FYI:</strong> You were copied on this email sent to <strong>${to}</strong>.
        </div>
        ${outBody}
      `;
      for (const ccEmail of ccEmails) {
        const ccHeaders = [
          `From: ${fromLine}`,
          `To: ${ccEmail}`,
          `Subject: ${encodeHeader(`[Copy] ${subject}`)}`,
          'MIME-Version: 1.0',
          'Content-Type: text/html; charset=utf-8',
        ];
        const ccRaw = buildMimeEmail(ccHeaders, ccNoticeBody, attList);
        const ccEncoded = Buffer.from(ccRaw).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        // Fire and forget — don't block on CC delivery
        fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ raw: ccEncoded }),
        }).catch(() => {});
      }
    }

    // "Remind me if no reply": a follow-up task for the sender, due N days out. The Gmail sync completes it
    // if the person answers first (marker: notes start with "Email follow-up").
    let followUp: { taskId: string; due: string; label: string } | null = null;
    const followDays = Number(followUpRaw);
    if (Number.isInteger(followDays) && followDays >= 1 && followDays <= 30) {
      try {
        let taskClient = clientId;
        if (!taskClient && dealId) {
          const { data: d } = await sigDb.from('crm_deals').select('client_id').eq('id', dealId).maybeSingle();
          taskClient = (d?.client_id as string | null) ?? undefined;
        }
        if (taskClient) {
          const due = chicagoToday(new Date(Date.now() + followDays * 86_400_000));
          const shortSubject = String(subject).slice(0, 90);
          const { data: t, error: tErr } = await sigDb.from('crm_tasks').insert([{
            client_id: taskClient, agent_id: userId, type: 'follow_up', title: `Follow up: ${shortSubject}`, due_date: due,
            notes: `Email follow-up — no reply yet to "${shortSubject}" (sent to ${to}).`,
            business_unit: ctx.businessUnit ?? 'commercial', status: 'open',
          }]).select('id').single();
          if (!tErr && t?.id) {
            const label = new Date(`${due}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
            followUp = { taskId: t.id as string, due, label };
          } else if (tErr) console.error('Follow-up task failed:', tErr.message);
        }
      } catch (e) { console.error('Follow-up task failed:', e); }
    }

    if (uploadPaths.length) await adminClient().storage.from(EMAIL_ATTACH_BUCKET).remove(uploadPaths).catch(() => {});
    return NextResponse.json({ success: true, emailId, clientId, followUp, copies: individual ? everyone.length : 1, ...(claim ? { draftSent: { key: claim.key, rev: claim.rev } } : {}) });
  } catch (err) {
    console.error('Gmail send error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
