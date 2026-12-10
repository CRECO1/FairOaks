// "Edit & send" on a Gmail draft keeps its files. Run: npx tsx scripts/gmail-draft-files.test.ts
import assert from 'node:assert';
import { copyDraftFiles, type CopyDeps } from '../src/lib/gmail-draft-copy';
import { checkGmailDraft, copyGmailDraftFiles, GMAIL_FILE_SUB, withGmailFiles } from '../src/lib/gmail-draft-files';
import { UPLOAD_ID } from '../src/lib/crm-attachments';

const USER = '11111111-1111-4111-8111-111111111111';
const MB = 1024 * 1024;
const file = (name: string, size: number, part = '1') => ({ name, size, part, mime: 'application/pdf' });

function deps(over: Partial<CopyDeps> = {}) {
  const stored: string[] = [], removed: string[] = [];
  let n = 0;
  const d: CopyDeps = {
    fetchFile: async () => ({ bytes: new Uint8Array(10) }),
    upload: async path => { stored.push(path); return true; },
    remove: async paths => { removed.push(...paths); },
    newId: () => `22222222-2222-4222-8222-${String(++n).padStart(12, '0')}`,
    ...over,
  };
  return { d, stored, removed };
}

async function main() {
  // A 10 MB booklet (over the old 3 MB limit) comes across, as a reference the send route accepts.
  const a = deps({ fetchFile: async () => ({ bytes: new Uint8Array(10 * MB) }) });
  const r = await copyDraftFiles({ messageId: 'abc', files: [file('Booklet 2026.pdf', 10 * MB)] }, USER, a.d);
  assert('files' in r && r.files.length === 1);
  assert.strictEqual(r.files[0].kind, 'upload');
  assert.strictEqual(r.files[0].sub, GMAIL_FILE_SUB);
  assert.strictEqual(r.files[0].size, 10 * MB);
  assert(UPLOAD_ID.test(r.files[0].id), r.files[0].id);

  // Too big for one email: refused before anything is stored.
  const big = deps();
  const r2 = await copyDraftFiles({ messageId: 'abc', files: [file('a.pdf', 16 * MB)] }, USER, big.d);
  assert('error' in r2 && r2.status === 413 && big.stored.length === 0);
  const r3 = await copyDraftFiles({ messageId: 'abc', files: [file('a.pdf', 10 * MB, '1'), file('b.pdf', 10 * MB, '2')] }, USER, big.d);
  assert('error' in r3 && r3.status === 413 && big.stored.length === 0);

  // Never a partial set: the second file fails, the first is taken back out.
  const half = deps({ fetchFile: async (_m, part) => (part === '2' ? null : { bytes: new Uint8Array(5) }) });
  const r4 = await copyDraftFiles({ messageId: 'abc', files: [file('a.pdf', 5, '1'), file('b.pdf', 5, '2')] }, USER, half.d);
  assert('error' in r4);
  assert.deepStrictEqual(half.removed, half.stored);

  // A newer copy replaces the older Gmail files and keeps what was attached in the CRM.
  const item = (id: string, sub?: string) => ({ kind: 'upload' as const, id, name: id, size: 1, type: 'application/pdf', sub });
  assert.deepStrictEqual(withGmailFiles([item('old', GMAIL_FILE_SUB), item('mine')], [item('new', GMAIL_FILE_SUB)]).map(f => f.id), ['new', 'mine']);

  // What the window is told.
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  assert.deepStrictEqual(await copyGmailDraftFiles('d1', 't', answer(200, { files: [] })), { files: [] });
  const gone = await copyGmailDraftFiles('d1', 't', answer(404, {}));
  assert('error' in gone && /Check Sent/.test(gone.error));
  const failed = await copyGmailDraftFiles('d1', 't', answer(502, { error: 'Couldn’t bring over this draft’s files.' }));
  assert('error' in failed && /Gmail ↗/.test(failed.error));
  assert.deepStrictEqual(await checkGmailDraft('d1', 't', answer(200, {})), { ok: true });
  assert('error' in await checkGmailDraft('d1', 't', answer(404, {})));
  assert('error' in await checkGmailDraft('d1', 't', answer(500, {})));

  console.log('gmail-draft-files: all passed');
}
main().catch(e => { console.error(e); process.exit(1); });
