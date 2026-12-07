// The draft guard's database side: saving, discarding and sending a draft by version (rules in draft-guard.ts).
//
// Every write here is conditional on the version (`.eq('rev', …)`), or is an insert that the table's key refuses the second time.
// So when two things happen in the same moment exactly one of them wins, whatever was read a millisecond earlier.
//
// Takes the database client as an argument and imports nothing that only runs on the server, because the send pipeline
// (gmail-send.ts) is also loaded by plain test scripts.
import type { SupabaseClient } from '@supabase/supabase-js';
import { classify, classifyClaim, classifyLegacy, type GuardMark } from '@/lib/draft-guard';

export type DraftRow = {
  draft_key: string; subject: string; to_emails: string; more_to: string; cc_emails: string; bcc_emails: string;
  body_html: string; context: Record<string, unknown> | null; updated_at: string; rev: number;
};
export type DraftContent = { subject: string; to_emails: string; more_to: string; cc_emails: string; bcc_emails: string; body_html: string; context: Record<string, unknown> };

const COLS = 'draft_key, subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at, rev';
const MARKS_KEPT_MS = 90 * 86_400_000;
const num = (v: unknown): number => Number(v);
const fix = (r: unknown): DraftRow | null => (r ? { ...(r as DraftRow), rev: num((r as DraftRow).rev) } : null);
const isV2 = (ctx: unknown) => !!ctx && typeof ctx === 'object' && (ctx as { v?: unknown }).v === 2;

/** The stored draft under this name (if any) and the newest "sent" mark for it (if any). Throws on a database error. */
export async function readDraftState(db: SupabaseClient, userId: string, key: string): Promise<{ row: DraftRow | null; mark: GuardMark }> {
  const [d, m] = await Promise.all([
    db.from('crm_email_drafts').select(COLS).eq('user_id', userId).eq('draft_key', key).maybeSingle(),
    db.from('crm_email_draft_sent').select('rev, sent_at, how').eq('user_id', userId).eq('draft_key', key).order('rev', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (d.error) throw new Error(d.error.message);
  if (m.error) throw new Error(m.error.message);
  const mark = m.data ? { rev: num((m.data as { rev: unknown }).rev), sent_at: String((m.data as { sent_at: unknown }).sent_at), how: String((m.data as { how: unknown }).how) } : null;
  return { row: fix(d.data), mark };
}

export type SaveResult =
  | { ok: true; rev: number; updated_at: string }
  | { ok: false; code: 'CHANGED'; draft: DraftRow }
  | { ok: false; code: 'SENT' | 'UNKNOWN'; at: string; how: string }
  | { ok: false; code: 'SENDING' | 'GONE' }
  // An old window (or a script that names no version) met a draft it may not touch. `sent` = it would have brought a sent draft back.
  | { ok: false; code: 'NEWER'; sent: boolean };

/**
 * Save a draft. `base` = the version the caller's text started from; null = "there is no draft under this name as far as I know";
 * undefined = the caller does not know about versions (a window not reloaded since the guard shipped): it may create a draft and may
 * replace an older-style one, never one saved by a window that does.
 */
export async function saveGuarded(db: SupabaseClient, userId: string, key: string, c: DraftContent, base: number | null | undefined): Promise<SaveResult> {
  const legacy = base === undefined;
  const values = { subject: c.subject, to_emails: c.to_emails, more_to: c.more_to, cc_emails: c.cc_emails, bcc_emails: c.bcc_emails, body_html: c.body_html };
  // A draft saved through the guard is stamped, so an old window can be told apart and kept from replacing it.
  const context = legacy ? c.context : { ...c.context, v: 2 };
  // Two tries: if the write matches nothing (someone saved in the same moment) the state is read again and judged afresh.
  for (let turn = 0; turn < 2; turn++) {
    const { row, mark } = await readDraftState(db, userId, key);
    const now = new Date().toISOString();
    let verdict: string;
    if (legacy) {
      const v = classifyLegacy({ row: row ? { rev: row.rev, v2: isV2(row.context) } : null, mark });
      if (v === 'newer' || v === 'sent') return { ok: false, code: 'NEWER', sent: v === 'sent' };
      verdict = v === 'overwrite' ? 'ok' : 'create';
    } else {
      verdict = classify(base, { row, mark });
    }
    if (verdict === 'changed') return { ok: false, code: 'CHANGED', draft: row! };
    if (verdict === 'sent' || verdict === 'unknown') return { ok: false, code: verdict === 'sent' ? 'SENT' : 'UNKNOWN', at: mark!.sent_at, how: mark!.how };
    if (verdict === 'sending') return { ok: false, code: 'SENDING' };
    if (verdict === 'gone') return { ok: false, code: 'GONE' };
    if (verdict === 'create') {
      const { data, error } = await db.from('crm_email_drafts').insert({ user_id: userId, draft_key: key, ...values, context, updated_at: now }).select('rev, updated_at').maybeSingle();
      if (!error && data) return { ok: true, rev: num((data as { rev: unknown }).rev), updated_at: String((data as { updated_at: unknown }).updated_at) };
      if (error && error.code !== '23505') throw new Error(error.message);
      continue;   // a draft appeared under this name in the same moment: judge again
    }
    // ok: replace exactly the version that was read (for a guarded save that is `base`).
    const { data, error } = await db.from('crm_email_drafts').update({ ...values, context, updated_at: now })
      .eq('user_id', userId).eq('draft_key', key).eq('rev', row!.rev).select('rev, updated_at');
    if (error) throw new Error(error.message);
    if (data?.length) return { ok: true, rev: num((data[0] as { rev: unknown }).rev), updated_at: String((data[0] as { updated_at: unknown }).updated_at) };
  }
  // Still losing the race after two tries: report what is there now.
  const { row, mark } = await readDraftState(db, userId, key);
  if (row) return legacy ? { ok: false, code: 'NEWER', sent: false } : { ok: false, code: 'CHANGED', draft: row };
  if (legacy) return { ok: false, code: 'NEWER', sent: !!mark };
  return mark && base !== null && mark.rev >= (base as number) ? { ok: false, code: 'SENT', at: mark.sent_at, how: mark.how } : { ok: false, code: 'GONE' };
}

export type DiscardResult = { ok: true } | { ok: false; code: 'CHANGED'; draft: DraftRow } | { ok: false; code: 'NEWER' } | { ok: false; code: 'SENDING' };

/**
 * Throw a draft away. With `base`, only that version is removed: if it was changed somewhere else since, the newer version stays and
 * comes back as the answer. Already gone (discarded or sent elsewhere) counts as done.
 */
export async function discardGuarded(db: SupabaseClient, userId: string, key: string, base: number | null | undefined): Promise<DiscardResult> {
  const { row, mark } = await readDraftState(db, userId, key);
  if (!row) return { ok: true };
  if (base === undefined) {
    if (isV2(row.context)) return { ok: false, code: 'NEWER' };
  } else {
    if (base === null || row.rev !== base) return { ok: false, code: 'CHANGED', draft: row };
    // It is on its way out from another window right now: leave it for that send to finish (or fail and hand it back).
    if (classify(base, { row, mark }) === 'sending') return { ok: false, code: 'SENDING' };
  }
  const { data, error } = await db.from('crm_email_drafts').delete().eq('user_id', userId).eq('draft_key', key).eq('rev', row.rev).select('draft_key');
  if (error) throw new Error(error.message);
  if (data?.length) return { ok: true };
  const again = await readDraftState(db, userId, key);   // saved in the same moment
  if (!again.row) return { ok: true };
  return base === undefined ? { ok: false, code: 'NEWER' } : { ok: false, code: 'CHANGED', draft: again.row };
}

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type Claim = { userId: string; key: string; rev: number };
export type ClaimRefusal = { code: 'DRAFT_CHANGED' | 'DRAFT_GONE' | 'DRAFT_SENT' | 'DRAFT_SENDING' | 'DRAFT_UNKNOWN'; error: string; at?: string; how?: string; rev?: number };
export type ClaimResult = { ok: true; claim: Claim | null } | ({ ok: false } & ClaimRefusal);

const clock = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
};
/** The one-line reason a send was refused, in the words the screens show. */
export function refusalText(code: ClaimRefusal['code'], at?: string, how?: string): string {
  const when = at && clock(at) ? ` at ${clock(at)}` : '';
  if (code === 'DRAFT_SENT') return how === 'scheduled' ? `This email was already scheduled${when} from another window. It was not sent again.` : `This email was already sent${when} from another window. It was not sent again.`;
  if (code === 'DRAFT_SENDING') return 'This email is being sent from another window right now. It was not sent again.';
  if (code === 'DRAFT_UNKNOWN') return `An earlier try to send this email${when} never reported back, so it may already have gone out. Check your Sent folder before sending it again.`;
  if (code === 'DRAFT_CHANGED') return 'This draft was changed somewhere else after this window last saved it. It was not sent.';
  return 'This draft was discarded somewhere else. It was not sent.';
}
const refuse = (code: ClaimRefusal['code'], extra: { at?: string; how?: string; rev?: number } = {}): ClaimResult => ({ ok: false, code, error: refusalText(code, extra.at, extra.how), ...extra });

/**
 * Before an email that came from a saved draft goes out: mark that exact version as "being sent". Only one sender can ever hold the
 * mark for a version (the table's key), so the same version cannot go out from two windows, however close together they press Send.
 * A send that names no draft (`key`/`rev` missing) is not guarded here: `claim` is null and it goes ahead as before.
 */
export async function claimForSend(db: SupabaseClient, userId: string, key: string | null | undefined, rev: number | null | undefined): Promise<ClaimResult> {
  if (!key || rev === null || rev === undefined || !Number.isFinite(rev)) return { ok: true, claim: null };
  const { row, mark } = await readDraftState(db, userId, key);
  const v = classifyClaim(rev, { row, mark });
  if (v === 'none') return { ok: true, claim: null };
  if (v === 'changed') return refuse('DRAFT_CHANGED', { rev: row!.rev, at: row!.updated_at });
  if (v === 'gone') return refuse('DRAFT_GONE');
  if (v === 'sent') return refuse('DRAFT_SENT', { at: mark!.sent_at, how: mark!.how });
  if (v === 'sending') return refuse('DRAFT_SENDING', { at: mark!.sent_at });
  if (v === 'unknown') return refuse('DRAFT_UNKNOWN', { at: mark!.sent_at });
  const { error } = await db.from('crm_email_draft_sent').insert({ user_id: userId, draft_key: key, rev, how: 'sending', sent_at: new Date().toISOString() });
  if (!error) {
    // The draft may have been saved again between the read and the mark. If so this send is of an out-of-date copy: hand the mark back.
    const { data: still, error: e2 } = await db.from('crm_email_drafts').select('rev').eq('user_id', userId).eq('draft_key', key).maybeSingle();
    if (e2 || !still || num((still as { rev: unknown }).rev) !== rev) {
      await releaseClaim(db, { userId, key, rev });
      return e2 ? refuse('DRAFT_SENDING') : still ? refuse('DRAFT_CHANGED', { rev: num((still as { rev: unknown }).rev) }) : refuse('DRAFT_GONE');
    }
    return { ok: true, claim: { userId, key, rev } };
  }
  if (error.code === '23505') return refuse('DRAFT_SENDING', { at: new Date().toISOString() });   // the other window got there first, this instant
  throw new Error(error.message);
}

/** The send definitely did not happen (Gmail refused it before anything went): hand the version back so it can be tried again. */
export async function releaseClaim(db: SupabaseClient, c: Claim): Promise<void> {
  const { error } = await db.from('crm_email_draft_sent').delete().eq('user_id', c.userId).eq('draft_key', c.key).eq('rev', c.rev).eq('how', 'sending');
  if (error) console.error('[draft-guard] could not release a send claim', error.message);
}

/**
 * The email went out (or was put in the Send later list): record it and remove the draft, so no other copy of it can be sent or saved
 * back. The mark is settled first: from that moment every other window is told "already sent", even if removing the draft fails.
 * Never throws: the email is already out, and the caller must still report success.
 */
export async function finishClaim(db: SupabaseClient, c: Claim, how: 'sent' | 'scheduled'): Promise<void> {
  try {
    const { error } = await db.from('crm_email_draft_sent').update({ how, sent_at: new Date().toISOString() }).eq('user_id', c.userId).eq('draft_key', c.key).eq('rev', c.rev);
    if (error) console.error('[draft-guard] could not settle a send mark', error.message);
    const del = await db.from('crm_email_drafts').delete().eq('user_id', c.userId).eq('draft_key', c.key).eq('rev', c.rev);
    if (del.error) console.error('[draft-guard] could not remove a sent draft', del.error.message);
    // Housekeeping: this person's marks older than 90 days are of no use to anyone.
    await db.from('crm_email_draft_sent').delete().eq('user_id', c.userId).lt('sent_at', new Date(Date.now() - MARKS_KEPT_MS).toISOString());
  } catch (e) { console.error('[draft-guard] finish failed', e instanceof Error ? e.message : e); }
}

/** This person's recent marks, newest version per draft name: what the browser needs to tell "sent" from "discarded". */
export async function recentMarks(db: SupabaseClient, userId: string, days = 14): Promise<Array<{ draft_key: string; rev: number; sent_at: string; how: string }>> {
  const { data, error } = await db.from('crm_email_draft_sent').select('draft_key, rev, sent_at, how').eq('user_id', userId)
    .gte('sent_at', new Date(Date.now() - days * 86_400_000).toISOString()).order('rev', { ascending: false }).limit(300);
  if (error) throw new Error(error.message);
  const seen = new Set<string>(); const out: Array<{ draft_key: string; rev: number; sent_at: string; how: string }> = [];
  for (const r of (data ?? []) as Array<{ draft_key: string; rev: unknown; sent_at: string; how: string }>) {
    if (seen.has(r.draft_key)) continue;
    seen.add(r.draft_key); out.push({ draft_key: r.draft_key, rev: num(r.rev), sent_at: r.sent_at, how: r.how });
  }
  return out;
}
