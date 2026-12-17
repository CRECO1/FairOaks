/**
 * The Copilot's email drafts: the same drafts the agent sees under Emails → Drafts and opens in the compose window.
 *
 * Nothing here can send anything. Every write goes through the draft guard (lib/draft-guard-server.ts), so a draft the
 * agent has edited since the Copilot last read it is never overwritten: the Copilot is handed the current text instead.
 * Drafts are strictly personal — every read and write is scoped to the signed-in agent's own id.
 */
import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readDraftState, saveGuarded } from '@/lib/draft-guard-server';
import { emailBodyHtml } from '@/lib/copilot-email-html';
import { htmlToText } from '@/lib/html-text';

/** A file on a draft, in the shape the compose window keeps it (CrmAttachItem in lib/crm-attachments). */
export type DraftFile = { kind: 'deal_doc' | 'form' | 'upload' | 'listing_flyer'; id: string; name: string; size: number | null; type: string; sub?: string };
/** Turns the files the model named (by id) into files on the draft, after the caller's access checks. */
export type DraftFileResolver = (refs: Record<string, unknown>[]) => Promise<{ files: DraftFile[] } | { error: string }>;

export const DRAFT_MAX_FILES = 10;
const EMAIL_RE = /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/;

/** Addresses from a list or a comma-separated string, without "Name <…>" wrappers. */
function addresses(v: unknown): { ok: string[]; bad: string[] } {
  const raw = (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[,;]/))
    .map(s => (s.match(/<([^<>]+)>/)?.[1] ?? s).trim()).filter(Boolean);
  const seen = new Set<string>();
  const ok: string[] = [], bad: string[] = [];
  for (const a of raw) {
    if (!EMAIL_RE.test(a)) { bad.push(a); continue; }
    if (!seen.has(a.toLowerCase())) { seen.add(a.toLowerCase()); ok.push(a); }
  }
  return { ok, bad };
}

type Ctx = Record<string, unknown> & { files?: DraftFile[] };
const filesOf = (context: unknown): DraftFile[] => {
  const f = context && typeof context === 'object' ? (context as Ctx).files : null;
  return Array.isArray(f) ? f : [];
};
const err = (error: string, extra: Record<string, unknown> = {}) => JSON.stringify({ error, ...extra });

export type SaveDraftDeps = {
  db: SupabaseClient;
  userId: string;
  /** The contact to address, already checked for access; or an error to hand back. */
  contact?: { email: string | null; label: string } | null;
  resolveFiles: DraftFileResolver;
};

export async function saveEmailDraft(input: Record<string, any>, d: SaveDraftDeps): Promise<{ result: string; made?: { subject: string; to: string; updated: boolean } }> {
  const to = addresses(input.to), cc = addresses(input.cc);
  const badAddr = [...to.bad, ...cc.bad];
  if (badAddr.length) return { result: err(`Not a valid email address: ${badAddr.join(', ')}. Look the person up with search_contacts or ask the agent. Nothing was saved.`) };
  if (d.contact?.email && !to.ok.some(a => a.toLowerCase() === d.contact!.email!.toLowerCase())) to.ok.unshift(d.contact.email);

  const refs = (Array.isArray(input.attachments) ? input.attachments : []) as Record<string, unknown>[];
  if (refs.length > DRAFT_MAX_FILES) return { result: err(`A draft holds up to ${DRAFT_MAX_FILES} files. Nothing was saved.`) };

  const subjectIn = typeof input.subject === 'string' ? input.subject.trim().slice(0, 500) : '';
  const bodyIn = typeof input.body === 'string' && input.body.trim() ? emailBodyHtml(input.body) : '';
  if (bodyIn.length > 300_000) return { result: err('That email body is too long to save as a draft.') };

  const key = typeof input.draft_id === 'string' && input.draft_id ? input.draft_id.slice(0, 200) : '';

  if (!key) {
    if (!subjectIn || !bodyIn) return { result: err('A new draft needs a subject and the full body.') };
    const moreTo = to.ok.join(', ');
    // The model sometimes repeats a call: the same draft twice in a few minutes is the same draft.
    const { data: recent } = await d.db.from('crm_email_drafts').select('draft_key, rev, context')
      .eq('user_id', d.userId).like('draft_key', 'dock:copilot:%').eq('subject', subjectIn).eq('body_html', bodyIn).eq('more_to', moreTo)
      .gte('updated_at', new Date(Date.now() - 10 * 60_000).toISOString()).limit(1);
    if (recent?.length && !refs.length) {
      const r = recent[0] as { draft_key: string; rev: unknown; context: unknown };
      return { result: JSON.stringify({ ok: true, sent: false, draft_id: r.draft_key, rev: Number(r.rev), subject: subjectIn, to: moreTo, attached: filesOf(r.context).map(f => f.name), note: 'This exact draft was already saved a moment ago; no second copy was made.' }) };
    }
    const got = refs.length ? await d.resolveFiles(refs) : { files: [] as DraftFile[] };
    if ('error' in got) return { result: err(`${got.error} Nothing was saved.`) };
    const newKey = `dock:copilot:${crypto.randomUUID()}`;
    const context: Ctx = { kind: 'dock', ...(d.contact ? { label: d.contact.label } : {}), ...(got.files.length ? { files: got.files } : {}) };
    const saved = await saveGuarded(d.db, d.userId, newKey, { subject: subjectIn, to_emails: '', more_to: moreTo, cc_emails: cc.ok.join(', '), bcc_emails: '', body_html: bodyIn, context }, null);
    if (!saved.ok) return { result: err('The draft could not be saved just now. Try once more.') };
    return {
      made: { subject: subjectIn, to: moreTo, updated: false },
      result: JSON.stringify({ ok: true, sent: false, draft_id: newKey, rev: saved.rev, subject: subjectIn, to: moreTo || null, cc: cc.ok.join(', ') || null, attached: got.files.map(f => f.name),
        note: `Saved in the agent's Emails → Drafts, NOT sent. An "Open draft" button is shown in the chat.${moreTo ? '' : ' It has no recipient yet — say so.'}` }),
    };
  }

  // Changing a draft that exists.
  const { row } = await readDraftState(d.db, d.userId, key);
  if (!row) return { result: err('That draft isn’t there any more (it was sent or discarded). Save a new one without draft_id if the agent still wants it.') };
  const rewrites = !!subjectIn || !!bodyIn;
  const current = { draft_id: key, rev: row.rev, subject: row.subject, to: row.more_to || row.to_emails, cc: row.cc_emails, text: htmlToText(row.body_html).slice(0, 6000), attached: filesOf(row.context).map(f => f.name) };
  if (rewrites && Number(input.rev) !== row.rev) {
    return { result: err('This draft has changed since you last saw it (the agent may have edited it). Nothing was saved. `current` is what it says now: make their change to that text, keep the rest of their wording, and call again with this rev.', { current }) };
  }
  let files = filesOf(row.context);
  const drop = (Array.isArray(input.remove_attachments) ? input.remove_attachments : []).map((n: unknown) => String(n).trim().toLowerCase()).filter(Boolean);
  if (drop.length) {
    const left = files.filter(f => !drop.includes(f.name.toLowerCase()));
    if (files.length - left.length === 0) return { result: err('None of those file names is on the draft. Nothing was saved.', { current }) };
    files = left;
  }
  if (refs.length) {
    const got = await d.resolveFiles(refs);
    if ('error' in got) return { result: err(`${got.error} Nothing was saved.`) };
    for (const f of got.files) if (!files.some(x => (x.kind === f.kind && x.id === f.id) || x.name === f.name)) files = [...files, f];
    if (files.length > DRAFT_MAX_FILES) return { result: err(`A draft holds up to ${DRAFT_MAX_FILES} files. Nothing was saved.`) };
  }
  const touchesTo = input.to !== undefined || !!d.contact?.email;
  const next = {
    subject: subjectIn || row.subject,
    to_emails: touchesTo ? '' : row.to_emails,
    more_to: touchesTo ? to.ok.join(', ') : row.more_to,
    cc_emails: input.cc !== undefined ? cc.ok.join(', ') : row.cc_emails,
    bcc_emails: row.bcc_emails,
    body_html: bodyIn || row.body_html,
    context: { ...(row.context ?? { kind: 'dock' }), files } as Ctx,
  };
  if (!files.length) delete next.context.files;
  const saved = await saveGuarded(d.db, d.userId, key, next, row.rev);
  if (!saved.ok) return { result: err('The draft was changed or sent in the same moment, so nothing was saved. Read it again with list_email_drafts.') };
  return {
    made: { subject: next.subject, to: next.more_to || next.to_emails, updated: true },
    result: JSON.stringify({ ok: true, sent: false, draft_id: key, rev: saved.rev, subject: next.subject, to: next.more_to || next.to_emails || null, cc: next.cc_emails || null, attached: files.map(f => f.name),
      note: 'The draft was updated in place in Emails → Drafts, NOT sent. An "Open draft" button is shown in the chat.' }),
  };
}

export async function listEmailDrafts(db: SupabaseClient, userId: string, query: unknown): Promise<string> {
  const { data, error } = await db.from('crm_email_drafts')
    .select('draft_key, subject, to_emails, more_to, cc_emails, body_html, context, updated_at, rev')
    .eq('user_id', userId).order('updated_at', { ascending: false }).limit(100);
  if (error) return err('Could not read the drafts just now.');
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const all = (data ?? []).map(r => ({
    draft_id: r.draft_key as string, rev: Number(r.rev), subject: (r.subject as string) || '(no subject)',
    to: [r.to_emails, r.more_to].filter(Boolean).join(', ') || null, cc: (r.cc_emails as string) || null,
    text: htmlToText(String(r.body_html ?? '')).slice(0, 2500), attached: filesOf(r.context).map(f => f.name), updated_at: r.updated_at as string,
  }));
  const hits = words.length ? all.filter(x => { const hay = `${x.subject} ${x.to ?? ''} ${x.text}`.toLowerCase(); return words.every(w => hay.includes(w)); }) : all;
  return JSON.stringify({ total: hits.length, drafts: hits.slice(0, 8) });
}
