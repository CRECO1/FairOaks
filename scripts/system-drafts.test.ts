// Drafts the CRM writes by itself must never replace a draft a person has opened or changed.
// Run: npx tsx scripts/system-drafts.test.ts
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { draftSum, saveSystemDraft, untouchedSystemDraft, type StoredDraft, type SystemDraft } from '../src/lib/system-drafts';

// A stand-in for the drafts table that understands just the calls saveSystemDraft makes, and applies the same
// "only if every condition matches" rule the real database applies. Like the real table it gives every insert and every update a new
// version number (rev) from one counter; `saved()` is a person's save, which does the same.
type Row = Record<string, unknown>;
let seq = 100;
const saved = (r: Row, patch: Row) => Object.assign(r, patch, { rev: ++seq });
function fakeDb(rows: Row[], hooks: { afterRead?: () => void; insertError?: { code: string; message: string } } = {}) {
  const log: string[] = [];
  const from = (table: string) => {
    assert.equal(table, 'crm_email_drafts');
    let op: 'select' | 'insert' | 'update' = 'select', payload: Row = {}; const conds: Array<[string, unknown]> = [];
    const match = (r: Row) => conds.every(([k, v]) => r[k] === v);
    const run = () => {
      if (op === 'insert') {
        if (hooks.insertError) return { data: null, error: hooks.insertError };
        if (rows.some(r => r.user_id === payload.user_id && r.draft_key === payload.draft_key)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        rows.push({ ...payload, rev: ++seq }); log.push('insert'); return { data: null, error: null };
      }
      if (op === 'update') {
        const hit = rows.filter(match); hit.forEach(r => Object.assign(r, payload, { rev: ++seq })); log.push(`update:${hit.length}`);
        return { data: hit.map(r => ({ draft_key: r.draft_key })), error: null };
      }
      return { data: rows.filter(match), error: null };
    };
    const q = {
      select: () => q,
      insert: (p: Row) => { op = 'insert'; payload = p; return q; },
      update: (p: Row) => { op = 'update'; payload = p; return q; },
      eq: (k: string, v: unknown) => { conds.push([k, v]); return q; },
      maybeSingle: async () => { const r = run(); const one = (r.data as Row[])[0] ?? null; const copy = one ? { ...one } : null; hooks.afterRead?.(); return { data: copy, error: null }; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    };
    return q;
  };
  return { db: { from } as unknown as SupabaseClient, rows, log };
}

const U = 'user-1', KEY = 'ownerupdate:listing-1:2026-W49';
const draft = (over: Partial<SystemDraft> = {}): SystemDraft => ({ userId: U, key: KEY, subject: 'Weekly update: 8000 Main', to: 'owner@example.com', bodyHtml: '<p>Hi Pat,</p><p>3 people have asked about the space.</p>', label: 'Owner update: 8000 Main', by: 'ownerupdate', ...over });
const find = (rows: Row[]) => rows.find(r => r.user_id === U && r.draft_key === KEY) as (Row & StoredDraft) | undefined;

(async () => {
  // ═══ 1. Nothing there yet: the CRM makes the draft and stamps it ═══
  {
    const t = fakeDb([]);
    assert.equal(await saveSystemDraft(t.db, draft()), 'made');
    const r = find(t.rows)!;
    assert.equal(r.subject, 'Weekly update: 8000 Main'); assert.equal(r.to_emails, 'owner@example.com');
    assert.deepEqual((r.context as { kind: string; label: string }).kind, 'dock');
    assert.equal((r.context as { label: string }).label, 'Owner update: 8000 Main');
    assert.equal(untouchedSystemDraft(r, 'ownerupdate'), true, 'a draft the CRM just wrote counts as untouched');
  }

  // ═══ 2. Its own untouched draft is refreshed with the new numbers ═══
  {
    const t = fakeDb([]);
    await saveSystemDraft(t.db, draft());
    const before = String(find(t.rows)!.updated_at);
    await new Promise(r => setTimeout(r, 3));
    assert.equal(await saveSystemDraft(t.db, draft({ bodyHtml: '<p>Hi Pat,</p><p>5 people have asked about the space.</p>' })), 'replaced');
    const r = find(t.rows)!;
    assert.match(String(r.body_html), /5 people/);
    assert.notEqual(String(r.updated_at), before);
    assert.equal(untouchedSystemDraft(r, 'ownerupdate'), true, 'still stamped after a refresh, so next week\'s run can refresh it again');
    assert.equal(t.rows.length, 1);
  }

  // ═══ 3. A person opened it: the email window saved it back with its own context. It is kept, to the letter ═══
  {
    const t = fakeDb([]);
    await saveSystemDraft(t.db, draft());
    const r = find(t.rows)!;
    saved(r, { body_html: '<p>Hi Pat,</p><p>3 people have asked about the space. Call me Tuesday.</p>', context: { kind: 'dock' }, updated_at: '2026-12-04T20:00:00.000Z' });
    const snapshot = JSON.stringify(r);
    assert.equal(await saveSystemDraft(t.db, draft({ bodyHtml: '<p>fresh numbers</p>' })), 'kept');
    assert.equal(JSON.stringify(find(t.rows)), snapshot, 'not one character of the person\'s draft changed');
    assert.deepEqual(t.log, ['insert'], 'no write was even attempted');
  }

  // ═══ 4. Changed while the stamp survived (a re-push from another device, a script): the fingerprint catches it ═══
  for (const change of [
    { subject: 'Weekly update: 8000 Main (revised)' }, { to_emails: 'owner@example.com, partner@example.com' }, { cc_emails: 'me@example.com' },
    { bcc_emails: 'me@example.com' }, { more_to: 'second@example.com' }, { body_html: '<p>Hi Pat,</p><p><b>3 people</b> have asked about the space.</p>' },
  ] as Row[]) {
    const t = fakeDb([]);
    await saveSystemDraft(t.db, draft());
    saved(find(t.rows)!, change);
    const snapshot = JSON.stringify(find(t.rows));
    assert.equal(await saveSystemDraft(t.db, draft({ bodyHtml: '<p>fresh numbers</p>' })), 'kept', `a changed ${Object.keys(change)[0]} keeps the draft`);
    assert.equal(JSON.stringify(find(t.rows)), snapshot);
  }

  // ═══ 5. A file was attached to it, the stamp is another writer's, or the stamp is malformed: kept ═══
  {
    const base = { subject: 's', to_emails: 't', more_to: '', cc_emails: '', bcc_emails: '', body_html: 'b' };
    const sum = draftSum(base);
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', auto: { by: 'ownerupdate', sum } } }, 'ownerupdate'), true);
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', auto: { by: 'ownerupdate', sum }, files: [{ id: 'f1' }] } }, 'ownerupdate'), false, 'a file was attached');
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', auto: { by: 'reoffer', sum } } }, 'ownerupdate'), false, 'another writer\'s draft');
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', auto: { by: 'ownerupdate', sum: '' } } }, 'ownerupdate'), false);
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', auto: 'ownerupdate' } }, 'ownerupdate'), false);
    assert.equal(untouchedSystemDraft({ ...base, context: { kind: 'dock', label: 'Owner update: 8000 Main' } }, 'ownerupdate'), false, 'a draft written before the stamp existed is treated as a person\'s');
    assert.equal(untouchedSystemDraft({ ...base, context: null }, 'ownerupdate'), false);
    assert.equal(untouchedSystemDraft({ ...base, context: [] }, 'ownerupdate'), false);
    // null and '' are the same content (the database may hold either for an empty Cc)
    assert.equal(draftSum({ ...base, cc_emails: null }), sum);
    assert.notEqual(draftSum({ ...base, subject: 't', to_emails: 's' }), sum, 'fields cannot swap places unnoticed');
  }

  // ═══ 6. A person saves between our read and our write: their save wins, ours changes nothing.
  //        (Their save carries the very same saved-at time on purpose: only the version number tells the two apart.) ═══
  {
    const t = fakeDb([]);
    await saveSystemDraft(t.db, draft());
    let once = true;
    const racing = fakeDb(t.rows, { afterRead: () => { if (!once) return; once = false; const r = find(t.rows)!; saved(r, { body_html: '<p>typed just now</p>', context: { kind: 'dock' }, updated_at: r.updated_at }); } });
    assert.equal(await saveSystemDraft(racing.db, draft({ bodyHtml: '<p>fresh numbers</p>' })), 'kept');
    assert.equal(find(t.rows)!.body_html, '<p>typed just now</p>');
    assert.deepEqual(racing.log, ['update:0'], 'the write was attempted and matched nothing');
  }

  // ═══ 7. A draft appears under the same name in the same moment as our insert: it stays. Any other database error is reported ═══
  {
    const t = fakeDb([], { afterRead: () => { if (!t.rows.length) t.rows.push({ user_id: U, draft_key: KEY, subject: 'mine', body_html: '<p>mine</p>', context: { kind: 'dock' }, updated_at: '2026-12-04T20:00:00.000Z', rev: ++seq }); } });
    assert.equal(await saveSystemDraft(t.db, draft()), 'kept');
    assert.equal(find(t.rows)!.subject, 'mine');
    const broken = fakeDb([], { insertError: { code: '57014', message: 'statement timeout' } });
    await assert.rejects(() => saveSystemDraft(broken.db, draft()), /statement timeout/);
  }

  // ═══ 8. Other people's drafts and other drafts of the same person are never touched ═══
  {
    const others: Row[] = [
      { user_id: 'user-2', draft_key: KEY, subject: 'theirs', body_html: '<p>theirs</p>', context: { kind: 'dock' }, updated_at: '2026-12-01T00:00:00.000Z' },
      { user_id: U, draft_key: 'contact:abc:new', subject: 'another', body_html: '<p>another</p>', context: { kind: 'contact' }, updated_at: '2026-12-01T00:00:00.000Z' },
    ];
    const snapshot = JSON.stringify(others);
    const t = fakeDb(others.map(r => ({ ...r })));
    assert.equal(await saveSystemDraft(t.db, draft()), 'made');
    assert.equal(await saveSystemDraft(t.db, draft({ bodyHtml: '<p>again</p>' })), 'replaced');
    assert.equal(JSON.stringify(t.rows.filter(r => !(r.user_id === U && r.draft_key === KEY))), snapshot);
  }

  console.log('system-drafts: ok');
})().catch(e => { console.error(e); process.exit(1); });
