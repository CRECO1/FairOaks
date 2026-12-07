import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized, dbError } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { discardGuarded, readDraftState, recentMarks, saveGuarded } from '@/lib/draft-guard-server';

/**
 * Email drafts — each agent's own unsent emails (crm_email_drafts), synced between devices.
 *
 *   GET                 -> { drafts: Draft[], sent: Mark[] }   the caller's drafts (each with its version, `rev`) and which draft
 *                                                              versions were sent or scheduled lately
 *   GET ?key=<key>      -> { draft: Draft | null, mark: Mark | null }   one draft, read fresh (the email window asks when it opens)
 *   PUT     { draft_key, subject, to, more_to, cc, bcc, body_html, context, base }   save one draft
 *   DELETE  ?key=<draft_key>&base=<rev>                        throw one away
 *
 * The draft guard (lib/draft-guard.ts): a save or discard says which version it started from (`base`; null = "a new draft"). If the
 * stored draft is a different version, or was sent, nothing is written and the answer is 409 with `code`:
 *   CHANGED (+ draft)  changed somewhere else        SENT (+ at, how)   already sent or scheduled
 *   GONE               discarded somewhere else      SENDING            on its way out from another window right now
 *   UNKNOWN (+ at)     a send of it never reported back: it may have gone out
 * A caller that sends no `base` at all is a window that has not been reloaded since the guard shipped (or a script). It keeps working
 * as before, except that it can never replace or remove a draft saved by a reloaded window, nor bring back one sent in the last day
 * (409 code NEWER).
 *
 * Strictly personal: every read and write is scoped to the signed-in user's id. If the table has not been created yet GET answers
 * { setup_needed: true } and the app keeps drafts on this device only until it exists.
 */
const MISSING_TABLE = '42P01';
const missing = (e: { code?: string; message?: string }) => e.code === MISSING_TABLE || /does not exist|schema cache/i.test(e.message || '');
const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const COLS = 'draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at, rev';
/** `base` as sent: a whole number, null ("no draft that I know of"), or absent (a caller that does not know about versions). */
function readBase(v: unknown): number | null | undefined | 'bad' {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 'null') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : 'bad';
}

export async function GET(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const db = adminClient();
  const one = clip(req.nextUrl.searchParams.get('key'), 200);
  if (one) {
    try {
      const { row, mark } = await readDraftState(db, ctx.userId, one);
      return NextResponse.json({ draft: row, mark }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (e) { return dbError('api/crm/email-drafts GET one', { message: e instanceof Error ? e.message : String(e) }); }
  }
  const { data, error } = await db.from('crm_email_drafts').select(COLS)
    .eq('user_id', ctx.userId).order('updated_at', { ascending: false }).limit(200);
  if (error) {
    if (missing(error)) return NextResponse.json({ drafts: [], setup_needed: true });
    return dbError('api/crm/email-drafts GET', error);
  }
  // Without the marks the browser cannot tell "sent" from "discarded"; it then says "gone", which is still safe.
  let sent: Awaited<ReturnType<typeof recentMarks>> = [];
  try { sent = await recentMarks(db, ctx.userId); } catch (e) { console.error('api/crm/email-drafts GET: marks', e instanceof Error ? e.message : e); }
  return NextResponse.json({ drafts: (data ?? []).map(d => ({ ...d, rev: Number((d as { rev: unknown }).rev) })), sent }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PUT(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const b = await req.json().catch(() => null) as Record<string, unknown> | null;
  const key = clip(b?.draft_key, 200);
  if (!key) return NextResponse.json({ error: 'draft_key required' }, { status: 400 });
  const base = readBase(b && 'base' in b ? b.base : undefined);
  if (base === 'bad') return NextResponse.json({ error: 'base is invalid' }, { status: 400 });
  const context = (b?.context && typeof b.context === 'object' && !Array.isArray(b.context) ? b.context : {}) as Record<string, unknown>;
  const content = {
    subject: clip(b?.subject, 500), to_emails: clip(b?.to, 2000), more_to: clip(b?.more_to, 2000),
    cc_emails: clip(b?.cc, 2000), bcc_emails: clip(b?.bcc, 2000), body_html: clip(b?.body_html, 300_000), context,
  };
  try {
    const r = await saveGuarded(adminClient(), ctx.userId, key, content, base);
    if (r.ok) return NextResponse.json({ ok: true, rev: r.rev, updated_at: r.updated_at });
    // NEWER goes to windows that have not been reloaded: they read `ok` and nothing else, and keep their text on their own device.
    if (r.code === 'NEWER') return NextResponse.json({ ok: false, code: 'NEWER', error: r.sent ? 'This email was already sent. Reload the CRM.' : 'This draft was changed in a newer window. Reload the CRM.' }, { status: 409 });
    return NextResponse.json({ ...r, error: 'This draft changed somewhere else.' }, { status: 409 });
  } catch (e) {
    const err = { message: e instanceof Error ? e.message : String(e) };
    if (missing(err)) return NextResponse.json({ ok: false, setup_needed: true });
    return dbError('api/crm/email-drafts PUT', err);
  }
}

export async function DELETE(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const key = clip(req.nextUrl.searchParams.get('key'), 200);
  if (!key) return NextResponse.json({ error: 'key required' }, { status: 400 });
  const base = readBase(req.nextUrl.searchParams.has('base') ? req.nextUrl.searchParams.get('base') : undefined);
  if (base === 'bad') return NextResponse.json({ error: 'base is invalid' }, { status: 400 });
  try {
    const r = await discardGuarded(adminClient(), ctx.userId, key, base);
    if (r.ok) return NextResponse.json({ ok: true });
    return NextResponse.json({ ...r, error: r.code === 'SENDING' ? 'It is being sent right now.' : 'This draft was changed somewhere else, so it was kept.' }, { status: 409 });
  } catch (e) {
    const err = { message: e instanceof Error ? e.message : String(e) };
    if (missing(err)) return NextResponse.json({ ok: true });
    return dbError('api/crm/email-drafts DELETE', err);
  }
}
