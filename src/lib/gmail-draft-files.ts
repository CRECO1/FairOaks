// Carries a Gmail draft's files into the CRM composer. The server copies them into CRM storage (api/gmail/drafts/files) and they
// are attached by reference, so any size an email can take comes across and a saved draft keeps them.
import type { CrmAttachItem } from '@/lib/crm-attachments';

export type GmailDraftFiles = { messageId: string; files: Array<{ name: string; size: number; part: string; mime: string }> };

/** How a file copied from a Gmail draft is labelled on the message, and how a newer copy replaces an older one. */
export const GMAIL_FILE_SUB = 'From your Gmail draft';

const GONE = 'The Gmail draft this copy came from is gone (sent or discarded). Check Sent before sending again; to send it anyway, start a new message.';

/** All of the draft's files as it is in Gmail now, or one error. */
export async function copyGmailDraftFiles(draftId: string, accessToken: string, get: typeof fetch = fetch): Promise<{ files: CrmAttachItem[] } | { error: string }> {
  const fail = (why: string) => ({ error: `${why} Send this one from Gmail (Drafts → Gmail ↗) so its files go with it.` });
  try {
    const r = await get('/api/gmail/drafts/files', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify({ id: draftId }) });
    if (r.status === 404) return { error: GONE };
    const j = await r.json().catch(() => ({})) as { files?: CrmAttachItem[]; error?: string };
    return r.ok && j.files ? { files: j.files } : fail(j.error ?? 'Couldn’t bring over this draft’s files.');
  } catch {
    return fail('Couldn’t bring over this draft’s files.');
  }
}

/** A reopened CRM copy that already holds the files: only make sure the Gmail draft has not been sent or discarded meanwhile. */
export async function checkGmailDraft(draftId: string, accessToken: string, get: typeof fetch = fetch): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await get(`/api/gmail/drafts?id=${encodeURIComponent(draftId)}`, { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' });
    if (r.status === 404) return { error: GONE };
    if (!r.ok) throw new Error(String(r.status));
    return { ok: true };
  } catch {
    return { error: 'Couldn’t check the Gmail draft. Close this window and open it again.' };
  }
}

/** The files on the message after a fresh copy: the new ones from Gmail, plus whatever was attached in the CRM. */
export const withGmailFiles = (current: CrmAttachItem[], fresh: CrmAttachItem[]): CrmAttachItem[] => [...fresh, ...current.filter(f => f.sub !== GMAIL_FILE_SUB)];

export const hasGmailSignature = (html: string) => /(class|data-smartmail)="[^"]*gmail_signature/.test(html);
