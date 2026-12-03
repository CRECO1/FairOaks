// Carries a Gmail draft's files into the CRM composer, as ordinary attachments.
export type GmailDraftFiles = { messageId: string; files: Array<{ name: string; size: number; part: string; mime: string }> };

// What one send from the composer can carry (the request is capped by the host).
const MAX_TOTAL = 3 * 1024 * 1024;

/** All of the draft's files, or one error. Never a partial set: a message missing a file must not look complete. */
export async function loadGmailDraftFiles(d: GmailDraftFiles, accessToken: string, get: typeof fetch = fetch): Promise<{ files: File[] } | { error: string }> {
  const fail = (why: string) => ({ error: `${why} Send this one from Gmail (Drafts → Gmail ↗) so its files go with it.` });
  if (d.files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) return fail('This draft’s files are too big to send from the CRM.');
  try {
    const files = await Promise.all(d.files.map(async f => {
      const q = new URLSearchParams({ messageId: d.messageId, part: f.part });
      const r = await get(`/api/gmail/mailbox-attachment?${q}`, { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      return new File([await r.arrayBuffer()], f.name, { type: f.mime });
    }));
    return { files };
  } catch {
    return fail('Couldn’t bring over this draft’s files.');
  }
}

/** A reopened CRM copy: read the Gmail draft as it is now (editing it there changes its message id), then its files. */
export async function reloadGmailDraftFiles(draftId: string, accessToken: string, get: typeof fetch = fetch): Promise<{ files: File[] } | { error: string }> {
  try {
    const r = await get(`/api/gmail/drafts?id=${encodeURIComponent(draftId)}`, { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' });
    if (r.status === 404) return { error: 'The Gmail draft this copy came from is gone (sent or discarded). Check Sent before sending again; to send it anyway, start a new message.' };
    const d = r.ok ? (await r.json()).draft : null;
    if (!d) throw new Error(String(r.status));
    return d.files.length ? loadGmailDraftFiles({ messageId: d.messageId, files: d.files }, accessToken, get) : { files: [] };
  } catch {
    return { error: 'Couldn’t check the Gmail draft for its files. Close this window and open it again.' };
  }
}

export const hasGmailSignature = (html: string) => /(class|data-smartmail)="[^"]*gmail_signature/.test(html);
