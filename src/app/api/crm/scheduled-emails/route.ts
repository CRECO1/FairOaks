import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { sendScheduledRow } from '@/lib/scheduled-emails';
import { resolveSignature, withBodyStyle, withSignature } from '@/lib/agent-signature';
import { findRepeat, mailboxOf, repeatAnswer } from '@/lib/send-repeat';
import { claimForSend, finishClaim, releaseClaim, type Claim } from '@/lib/draft-guard-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Your scheduled ("send later") emails. Personal: you only ever see and change your own.
// GET                          → { items: [...] }  pending + failed ones
// GET ?id=<id>                 → { preview } the email as the recipient gets it (body style + signature; the open-tracking pixel is never included), for the Preview button
// POST { send_at, payload }    → schedule (payload = what Compose would POST to /api/gmail/send). When the payload names the saved draft it was written in
//                                (draftKey + draftRev), scheduling uses that draft up exactly as sending does: 409 { code: DRAFT_… } if another window
//                                already sent, scheduled or changed it.
// PATCH { id, action: 'cancel' | 'send_now' | 'reschedule', send_at? }   send_now answers 409 { repeat } when someone already got it; send again with confirmRepeat: repeat.token
// PATCH { id, action: 'edit', to?, cc?, subject?, body? } → change what a still-waiting email says (signature is added at send time, so body is the text without it)
const MAX_PENDING = 50;
const MAX_PAYLOAD = 400_000; // characters of JSON — scheduled mail carries CRM-file references, never uploaded files

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const previewId = req.nextUrl.searchParams.get('id');
  if (previewId) {
    const db = adminClient();
    const { data: row } = await db.from('crm_scheduled_emails').select('id, user_id, send_at, payload, status').eq('id', previewId).maybeSingle();
    if (!row || row.user_id !== ctx.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const p = (row.payload ?? {}) as { to?: string; cc?: string; bcc?: string; subject?: string; body?: string; crmAttachments?: Array<{ kind?: string; id?: string }> };
    const sig = await resolveSignature(db, { agentId: ctx.userId });
    const files: string[] = [];
    for (const a of Array.isArray(p.crmAttachments) ? p.crmAttachments : []) {
      if (a?.kind === 'listing_flyer' && typeof a.id === 'string') {
        const { data: l } = await db.from('crm_listings').select('name').eq('id', a.id).maybeSingle();
        files.push(l?.name ? `Property flyer — ${l.name}` : 'Property flyer');
      } else files.push('Attachment from the CRM');
    }
    return NextResponse.json({ preview: { to: p.to ?? '', cc: p.cc ?? '', bcc: p.bcc ?? '', subject: p.subject ?? '', html: withBodyStyle(withSignature(String(p.body ?? ''), sig)), body: String(p.body ?? ''), editable: row.status === 'pending' || row.status === 'failed', files } });
  }
  const { data, error } = await adminClient().from('crm_scheduled_emails')
    .select('id, send_at, summary_to, summary_subject, status, attempts, last_error, created_at')
    .eq('user_id', ctx.userId).in('status', ['pending', 'sending', 'failed']).order('send_at', { ascending: true }).limit(100);
  if (error) return dbError('api/crm/scheduled-emails GET', error);
  return NextResponse.json({ items: data ?? [] });
}

export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const b = await req.json().catch(() => null) as { send_at?: string; payload?: Record<string, unknown> } | null;
  const when = b?.send_at ? new Date(b.send_at) : null;
  const raw = b?.payload;
  if (!when || isNaN(when.getTime()) || !raw) return NextResponse.json({ error: 'send_at and payload are required' }, { status: 400 });
  // Which draft this is, and which version of it. Kept out of the stored email: when its time comes the draft is long gone.
  const { draftKey: draftKeyRaw, draftRev: draftRevRaw, ...p } = raw;
  const draftKey = typeof draftKeyRaw === 'string' && draftKeyRaw.length > 0 && draftKeyRaw.length <= 200 ? draftKeyRaw : null;
  const draftRev = typeof draftRevRaw === 'number' && Number.isSafeInteger(draftRevRaw) && draftRevRaw > 0 ? draftRevRaw : null;
  if (when.getTime() < Date.now() + 60_000) return NextResponse.json({ error: 'Pick a time at least a minute from now.' }, { status: 400 });
  if (when.getTime() > Date.now() + 90 * 86_400_000) return NextResponse.json({ error: 'You can schedule up to 90 days ahead.' }, { status: 400 });
  if (p.userId !== ctx.userId) return NextResponse.json({ error: 'That email is not yours to schedule.' }, { status: 403 });
  if (!p.to || !p.subject || !p.body) return NextResponse.json({ error: 'to, subject and body are required' }, { status: 400 });
  if (Array.isArray(p.attachments) && p.attachments.length) return NextResponse.json({ error: 'Files from your computer can’t be scheduled yet — attach them from Deal docs, or send now.' }, { status: 400 });
  if (JSON.stringify(p).length > MAX_PAYLOAD) return NextResponse.json({ error: 'That email is too large to schedule.' }, { status: 413 });
  const db = adminClient();
  const { count } = await db.from('crm_scheduled_emails').select('id', { count: 'exact', head: true }).eq('user_id', ctx.userId).eq('status', 'pending');
  if ((count ?? 0) >= MAX_PENDING) return NextResponse.json({ error: `You already have ${MAX_PENDING} emails waiting. Cancel some first.` }, { status: 400 });
  const recipients = String(p.to).split(/[,;]+/).map(x => x.trim()).filter(Boolean);
  // Draft guard: claim this version of the draft first, so two windows cannot both schedule (or one schedule and one send) the same email.
  let claim: Claim | null = null;
  if (draftKey && draftRev !== null) {
    let c: Awaited<ReturnType<typeof claimForSend>>;
    try { c = await claimForSend(db, ctx.userId, draftKey, draftRev); }
    catch (e) { console.error('api/crm/scheduled-emails POST: draft claim failed', e instanceof Error ? e.message : e); return NextResponse.json({ error: 'Could not check this draft just now, so nothing was scheduled. Try again in a moment.' }, { status: 503 }); }
    if (!c.ok) return NextResponse.json({ error: c.error.replace(/It was not sent again\.|It was not sent\./, 'It was not scheduled.'), code: c.code, at: c.at, how: c.how, rev: c.rev }, { status: 409 });
    claim = c.claim;
  }
  const { data, error } = await db.from('crm_scheduled_emails').insert({
    user_id: ctx.userId, send_at: when.toISOString(), payload: p,
    summary_to: recipients.slice(0, 3).join(', ') + (recipients.length > 3 ? ` +${recipients.length - 3}` : ''), summary_subject: String(p.subject).slice(0, 200),
  }).select('id, send_at, summary_to, summary_subject, status').single();
  if (error) { if (claim) await releaseClaim(db, claim); return dbError('api/crm/scheduled-emails POST', error); }
  if (claim) await finishClaim(db, claim, 'scheduled');
  return NextResponse.json({ item: data, ...(claim ? { draftSent: { key: claim.key, rev: claim.rev } } : {}) });
}

export async function PATCH(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const b = await req.json().catch(() => ({})) as { id?: string; action?: string; send_at?: string; to?: string; cc?: string; subject?: string; body?: string; confirmRepeat?: string };
  if (!b.id || !['cancel', 'send_now', 'reschedule', 'edit'].includes(b.action ?? '')) return NextResponse.json({ error: 'id and action required' }, { status: 400 });
  const db = adminClient();
  const { data: row } = await db.from('crm_scheduled_emails').select('id, user_id, status').eq('id', b.id).maybeSingle();
  if (!row || row.user_id !== ctx.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (b.action === 'cancel') {
    const { data } = await db.from('crm_scheduled_emails').update({ status: 'cancelled' }).eq('id', b.id).in('status', ['pending', 'failed']).select('id').maybeSingle();
    return data ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'It was already sent or is sending right now.' }, { status: 409 });
  }
  if (b.action === 'edit') {
    const { data: cur } = await db.from('crm_scheduled_emails').select('payload, status').eq('id', b.id).maybeSingle();
    if (!cur || (cur.status !== 'pending' && cur.status !== 'failed')) return NextResponse.json({ error: 'It is already sending or was sent, so it can’t be changed.' }, { status: 409 });
    const p = { ...((cur.payload ?? {}) as Record<string, unknown>) };
    if (typeof b.to === 'string') p.to = b.to.trim();
    if (typeof b.cc === 'string') p.cc = b.cc.trim();
    if (typeof b.subject === 'string') p.subject = b.subject.trim();
    if (typeof b.body === 'string') p.body = b.body;
    if (!p.to || !p.subject || !p.body) return NextResponse.json({ error: 'It needs a recipient, a subject and some text.' }, { status: 400 });
    if (JSON.stringify(p).length > MAX_PAYLOAD) return NextResponse.json({ error: 'That email is too large.' }, { status: 413 });
    const recipients = String(p.to).split(/[,;]+/).map(x => x.trim()).filter(Boolean);
    const { data } = await db.from('crm_scheduled_emails').update({
      payload: p, summary_to: recipients.slice(0, 3).join(', ') + (recipients.length > 3 ? ` +${recipients.length - 3}` : ''), summary_subject: String(p.subject).slice(0, 200),
    }).eq('id', b.id).in('status', ['pending', 'failed']).select('id').maybeSingle();
    return data ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'It is already sending or was sent, so it can’t be changed.' }, { status: 409 });
  }
  if (b.action === 'reschedule') {
    const when = b.send_at ? new Date(b.send_at) : null;
    if (!when || isNaN(when.getTime()) || when.getTime() < Date.now() + 60_000) return NextResponse.json({ error: 'Pick a time at least a minute from now.' }, { status: 400 });
    if (when.getTime() > Date.now() + 90 * 86_400_000) return NextResponse.json({ error: 'You can schedule up to 90 days ahead.' }, { status: 400 });
    const { data } = await db.from('crm_scheduled_emails').update({ send_at: when.toISOString(), last_error: null }).eq('id', b.id).eq('status', 'pending').select('id').maybeSingle();
    return data ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'It is already sending or was sent.' }, { status: 409 });
  }
  // send_now. First the repeat warning, before anything changes: if one of these people already got nearly this email in the last day,
  // answer who and when, and send only when the request quotes that earlier email back (the owner pressed "Send again").
  const confirmRepeat = typeof b.confirmRepeat === 'string' ? b.confirmRepeat : undefined;
  try {
    const { data: cur } = await db.from('crm_scheduled_emails').select('payload').eq('id', b.id).maybeSingle();
    const p = (cur?.payload ?? {}) as { to?: string; cc?: string; bcc?: string; subject?: string; body?: string };
    const split = (v?: string) => String(v ?? '').split(/[,;]+/).map(x => x.trim()).filter(Boolean);
    const mailbox = await mailboxOf(ctx.userId);
    const repeat = mailbox ? await findRepeat(mailbox, { recipients: [...split(p.to), ...split(p.cc), ...split(p.bcc)], subject: String(p.subject ?? ''), bodyHtml: String(p.body ?? '') }) : null;
    if (repeat && confirmRepeat !== repeat.token) return NextResponse.json(repeatAnswer(repeat), { status: 409 });
  } catch (e) { console.error('api/crm/scheduled-emails send_now: repeat check failed', e instanceof Error ? e.message : e); /* the send pipeline checks again */ }
  // A failed one gets another try; the claim inside makes sure it can only ever go out once.
  if (row.status === 'failed') await db.from('crm_scheduled_emails').update({ status: 'pending', attempts: 0, last_error: null }).eq('id', b.id).eq('status', 'failed');
  const r = await sendScheduledRow(b.id, { confirmRepeat });
  if (r.status === 'sent') return NextResponse.json({ ok: true, sent: true });
  if (r.status === 'skipped') return NextResponse.json({ error: 'It is already being sent.' }, { status: 409 });
  if (r.repeat) return NextResponse.json(repeatAnswer(r.repeat), { status: 409 });
  return NextResponse.json({ error: r.error ?? 'It did not send.', status: r.status }, { status: 502 });
}
