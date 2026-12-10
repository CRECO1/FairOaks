import { NextRequest, NextResponse } from 'next/server';
import { getCrmContext, unauthorized } from '@/lib/crm-auth';
import { adminClient } from '@/lib/supabase-admin';
import { callerMailboxes } from '@/lib/gmail-mailbox';
import { fetchAttachment, getGmailDraft } from '@/lib/gmail-live';
import { copyDraftFiles } from '@/lib/gmail-draft-copy';
import { EMAIL_ATTACH_BUCKET } from '@/lib/email-attachments';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST /api/gmail/drafts/files { id, account? } → copy the files of one draft in the CALLER'S OWN Gmail into their own
// `pending/<their id>/…` folder, and answer with the references the composer attaches. Nothing is sent or changed in Gmail.
export async function POST(req: NextRequest) {
  const ctx = await getCrmContext(req);
  if (!ctx) return unauthorized();
  const b = await req.json().catch(() => ({})) as { id?: unknown; account?: unknown };
  const id = typeof b.id === 'string' ? b.id : '';
  if (!/^[\w-]{4,60}$/.test(id)) return NextResponse.json({ error: 'Invalid draft' }, { status: 400 });
  const boxes = await callerMailboxes(ctx.userId);
  const box = boxes.find(x => x.email && x.email === b.account) ?? boxes[0];
  if (!box) return NextResponse.json({ error: 'Gmail not connected' }, { status: 401 });
  const draft = await getGmailDraft(box.accessToken, id);
  if (!draft) return NextResponse.json({ error: 'That draft is gone from Gmail.' }, { status: 404 });
  const st = adminClient().storage.from(EMAIL_ATTACH_BUCKET);
  const r = await copyDraftFiles({ messageId: draft.messageId, files: draft.files }, ctx.userId, {
    fetchFile: (messageId, part) => fetchAttachment(box.accessToken, messageId, part),
    upload: async (path, bytes, mime) => {
      const { error } = await st.upload(path, bytes, { contentType: mime });
      if (error) console.error('api/gmail/drafts/files upload:', error.message);
      return !error;
    },
    remove: paths => st.remove(paths),
    newId: () => crypto.randomUUID(),
  });
  return 'error' in r ? NextResponse.json({ error: r.error }, { status: r.status }) : NextResponse.json({ files: r.files });
}
