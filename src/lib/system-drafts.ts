// Drafts the CRM writes by itself (the weekly owner update, the second-touch follow-up, the re-offer) go through here, so they can
// never replace a draft a person has opened or changed.
//
// How it knows: when the CRM writes a draft it stamps the draft's context with who wrote it and a fingerprint of exactly what it
// wrote ({ auto: { by, sum } }). The email window rewrites a draft's context whenever it saves, so the stamp is gone the moment a
// person opens the draft; and if anything else changes the draft while leaving the stamp, the fingerprint no longer matches.
// A draft is replaced only when the stamp is there, is ours, and still matches. The write itself is conditional on the draft still
// being the version we just read (crm_email_drafts.rev, which the database raises on every save: lib/draft-guard.ts), so a save that
// lands between our read and our write wins and ours does nothing.
// Drafts written before this file existed carry no stamp: they are treated as a person's and kept.
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export type SystemDraftWriter = 'ownerupdate' | 'secondtouch' | 'reoffer';
export type SystemDraft = { userId: string; key: string; subject: string; to: string; bodyHtml: string; label: string; by: SystemDraftWriter };
/** made = a new draft · replaced = our own untouched draft, refreshed · kept = a person's draft is there and was left exactly as it is */
export type SystemDraftResult = 'made' | 'replaced' | 'kept';

type Content = { subject?: string | null; to_emails?: string | null; more_to?: string | null; cc_emails?: string | null; bcc_emails?: string | null; body_html?: string | null };
export type StoredDraft = Content & { context?: unknown; updated_at?: string | null; rev?: number | string | null };

/** A fingerprint of everything in a draft that a person can change. */
export function draftSum(d: Content): string {
  const parts = [d.subject, d.to_emails, d.more_to, d.cc_emails, d.bcc_emails, d.body_html].map(v => String(v ?? ''));
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** True only when this stored draft is exactly what `by` wrote: its stamp is there, names the same writer, and still matches the content. */
export function untouchedSystemDraft(row: StoredDraft, by: SystemDraftWriter): boolean {
  const ctx = row.context && typeof row.context === 'object' && !Array.isArray(row.context) ? row.context as { auto?: unknown; files?: unknown } : null;
  const auto = ctx?.auto && typeof ctx.auto === 'object' ? ctx.auto as { by?: unknown; sum?: unknown } : null;
  if (!auto || auto.by !== by || typeof auto.sum !== 'string' || !auto.sum) return false;
  if (Array.isArray(ctx?.files) && ctx.files.length) return false;   // someone attached a file to it
  return auto.sum === draftSum(row);
}

/** Save a draft the CRM wrote. Never sends anything, and never replaces a draft a person has opened or changed. Throws only on a database error. */
export async function saveSystemDraft(db: SupabaseClient, d: SystemDraft): Promise<SystemDraftResult> {
  const content = { subject: d.subject, to_emails: d.to, more_to: '', cc_emails: '', bcc_emails: '', body_html: d.bodyHtml };
  const fresh = { ...content, context: { kind: 'dock', label: d.label, auto: { by: d.by, sum: draftSum(content) } }, updated_at: new Date().toISOString() };

  const { data: cur, error: readErr } = await db.from('crm_email_drafts')
    .select('subject, to_emails, more_to, cc_emails, bcc_emails, body_html, context, updated_at, rev')
    .eq('user_id', d.userId).eq('draft_key', d.key).maybeSingle();
  if (readErr) throw new Error(readErr.message);

  if (!cur) {
    const { error } = await db.from('crm_email_drafts').insert({ user_id: d.userId, draft_key: d.key, ...fresh });
    if (!error) return 'made';
    if (error.code === '23505') return 'kept';   // a draft appeared under this name in the same moment: it stays
    throw new Error(error.message);
  }
  const row = cur as StoredDraft;
  if (row.rev === null || row.rev === undefined || !untouchedSystemDraft(row, d.by)) return 'kept';

  const { data: done, error } = await db.from('crm_email_drafts').update(fresh)
    .eq('user_id', d.userId).eq('draft_key', d.key).eq('rev', row.rev).select('draft_key');
  if (error) throw new Error(error.message);
  return done?.length ? 'replaced' : 'kept';     // nothing matched: it was saved by someone between our read and our write
}
