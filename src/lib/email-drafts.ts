import { createClient } from '@/lib/supabase/client';

// Server copy of the composer drafts (crm_email_drafts, owner-only RLS). EmailComposer keeps writing its
// instant localStorage copy; this mirrors it so the Email page can list every draft and another device can
// pick one up. Every call is best-effort: a failed save never gets in the way of typing.

export type DraftKind = 'deal' | 'contact' | 'contact-reply' | 'dock';

// Where a draft lives, so "Open" can put the agent back in the same composer (its draftKey must match).
export type DraftMeta = {
  kind: DraftKind;
  dealId?: string | null;
  clientId?: string | null;
  threadId?: string | null;
  toEmail?: string | null;
  toName?: string | null;
  openTo?: string | null;
  openSubject?: string | null;
};

export type ServerDraft = {
  id: string;
  draft_key: string;
  kind: DraftKind;
  deal_id: string | null;
  client_id: string | null;
  thread_id: string | null;
  to_email: string | null;
  to_name: string | null;
  open_to: string | null;
  open_subject: string | null;
  subject: string | null;
  more_to: string | null;
  cc: string | null;
  bcc: string | null;
  body_html: string | null;
  preview: string | null;
  updated_at: string;
};

export const DRAFTS_CHANGED = 'crm-email-drafts-changed';
const changed = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event(DRAFTS_CHANGED)); };

const db = () => createClient();

export async function saveServerDraft(key: string, meta: DraftMeta | undefined, d: { subject: string; moreTo: string; cc: string; bcc: string; bodyHtml: string; text: string }) {
  try {
    const { error } = await db().from('crm_email_drafts').upsert({
      draft_key: key,
      kind: meta?.kind ?? 'dock',
      deal_id: meta?.dealId ?? null,
      client_id: meta?.clientId ?? null,
      thread_id: meta?.threadId ?? null,
      to_email: meta?.toEmail ?? null,
      to_name: meta?.toName ?? null,
      open_to: meta?.openTo ?? null,
      open_subject: meta?.openSubject ?? null,
      subject: d.subject,
      more_to: d.moreTo,
      cc: d.cc,
      bcc: d.bcc,
      body_html: d.bodyHtml,
      preview: d.text.replace(/\s+/g, ' ').slice(0, 200),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,draft_key' });
    if (!error) changed();
  } catch { /* offline: the localStorage copy still has it */ }
}

export async function deleteServerDraft(key: string) {
  try {
    const { error } = await db().from('crm_email_drafts').delete().eq('draft_key', key);
    if (!error) changed();
  } catch { /* ignore */ }
}

export async function deleteServerDraftById(id: string) {
  const { error } = await db().from('crm_email_drafts').delete().eq('id', id);
  if (error) throw error;
  changed();
}

export async function loadServerDraft(key: string): Promise<ServerDraft | null> {
  try {
    const { data } = await db().from('crm_email_drafts').select('*').eq('draft_key', key).maybeSingle();
    return (data as ServerDraft | null) ?? null;
  } catch { return null; }
}

export async function listServerDrafts(): Promise<ServerDraft[]> {
  const { data, error } = await db().from('crm_email_drafts').select('*').order('updated_at', { ascending: false }).limit(200);
  if (error) throw error;
  return (data ?? []) as ServerDraft[];
}
