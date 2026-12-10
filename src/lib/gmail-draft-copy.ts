// Server side of "Edit & send" on a Gmail draft: copy the draft's files from Gmail into the CRM's own storage, so they are attached
// to the message by reference ('upload', the same as a file attached from the computer). The bytes never pass through the browser, so
// the 4.5 MB request limit does not apply, and the saved draft keeps them. The storage and Gmail calls are handed in, so a plain
// test script can run this.
import type { CrmAttachItem } from '@/lib/crm-attachments';
import { GMAIL_FILE_SUB, type GmailDraftFiles } from '@/lib/gmail-draft-files';
import { safeObjectName } from '@/lib/safe-object-name';

const FILE_MAX = 15 * 1024 * 1024;   // the most a single emailed file may be
const TOTAL_MAX = 18 * 1024 * 1024;  // all files on one email (Gmail's 25 MB message limit minus what encoding adds)

export type CopyDeps = {
  fetchFile: (messageId: string, part: string) => Promise<{ bytes: Uint8Array } | null>;
  upload: (path: string, bytes: Uint8Array, mime: string) => Promise<boolean>;
  remove: (paths: string[]) => Promise<unknown>;
  newId: () => string;
};

/** All of the draft's files, or one error. Never a partial set: a message missing a file must not look complete. */
export async function copyDraftFiles(draft: GmailDraftFiles, userId: string, deps: CopyDeps): Promise<{ files: CrmAttachItem[] } | { status: number; error: string }> {
  const tooBig = { status: 413, error: 'This draft’s files are too big to email from the CRM (15 MB per file, 18 MB in total).' };
  if (draft.files.some(f => f.size > FILE_MAX) || draft.files.reduce((n, f) => n + f.size, 0) > TOTAL_MAX) return tooBig;
  const files: CrmAttachItem[] = [];
  const fail = async (r: { status: number; error: string }) => { if (files.length) await deps.remove(files.map(f => f.id)).catch(() => undefined); return r; };
  const lost = { status: 502, error: 'Couldn’t bring over this draft’s files.' };
  // One at a time: a few large files together would not fit in the function's memory comfortably.
  for (const f of draft.files) {
    try {
      const got = await deps.fetchFile(draft.messageId, f.part);
      if (!got) return fail(lost);
      const path = `pending/${userId}/${deps.newId()}/${safeObjectName(f.name, 120)}`;
      if (!(await deps.upload(path, got.bytes, f.mime))) return fail(lost);
      files.push({ kind: 'upload', id: path, name: f.name, size: got.bytes.byteLength, type: f.mime, sub: GMAIL_FILE_SUB });
    } catch { return fail(lost); }
  }
  return { files };
}
