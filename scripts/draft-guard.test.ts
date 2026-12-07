// The draft guard's rules (src/lib/draft-guard.ts): which saves, discards and sends go through, and which are stopped.
// No database and no browser. Run: npx tsx scripts/draft-guard.test.ts
// DRAFT_GUARD_MODULE=/path/to/a/changed/copy.ts loads that copy instead: a deliberately broken copy must make this test FAIL.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type * as Guard from '../src/lib/draft-guard';

(async () => {
  const g = await import(process.env.DRAFT_GUARD_MODULE ? resolve(process.env.DRAFT_GUARD_MODULE) : '../src/lib/draft-guard') as typeof Guard;
  const { classify, classifyLegacy, classifyClaim, sameDraftText, syncDecision, SENDING_FRESH_MS, LEGACY_SENT_BLOCK_MS } = g;

  const NOW = Date.parse('2026-12-04T18:15:00Z');
  const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
  const row = (rev: number) => ({ rev });
  const mark = (rev: number, how = 'sent', minAgo = 4) => ({ rev, how, sent_at: at(minAgo) });
  let n = 0;
  const is = (got: unknown, want: unknown, what: string) => { n++; assert.deepEqual(got, want, what); };

  // ═══ 1. A save from a window that knows the version it started from ═══
  is(classify(5, { row: row(5), mark: null }, NOW), 'ok', 'the stored draft is the version this window has');
  is(classify(5, { row: row(6), mark: null }, NOW), 'changed', 'a later version is stored: changed somewhere else');
  is(classify(5, { row: row(4), mark: null }, NOW), 'changed', 'any other version counts, not only a higher one');
  is(classify(5, { row: null, mark: null }, NOW), 'gone', 'nothing stored and not sent: discarded somewhere else');
  is(classify(5, { row: null, mark: mark(5) }, NOW), 'sent', 'this very version was sent');
  is(classify(5, { row: null, mark: mark(7) }, NOW), 'sent', 'a later version of it was sent');
  is(classify(5, { row: null, mark: mark(5, 'scheduled') }, NOW), 'sent', 'scheduled counts as sent');
  is(classify(5, { row: null, mark: mark(4) }, NOW), 'gone', 'the mark is about an OLDER draft of the same name: not this one');
  is(classify(9, { row: row(9), mark: mark(5) }, NOW), 'ok', 'the name is reused after a send: yesterday\'s mark does not block today\'s draft');
  is(classify(9, { row: row(12), mark: mark(5) }, NOW), 'changed', 'and today\'s draft is still guarded');
  // A stale copy of a sent draft while a NEW draft sits under the same name: still "sent", never "changed" (it must not be loaded over)
  is(classify(5, { row: row(9), mark: mark(5) }, NOW), 'sent', 'a stale copy of the sent version, with a newer draft under the same name');
  is(classify(5, { row: row(5), mark: mark(5, 'sending', 0.5) }, NOW), 'sending', 'being sent from another window right now');
  is(classify(5, { row: row(5), mark: mark(5, 'sending', 30) }, NOW), 'unknown', 'a send that started half an hour ago and never reported back');
  is(classify(5, { row: null, mark: mark(5, 'sending', 30) }, NOW), 'unknown', 'the same, with the draft gone');
  is(classify(5, { row: row(5), mark: mark(5, 'sending', SENDING_FRESH_MS / 60_000 - 0.01) }, NOW), 'sending', 'just inside the limit');
  is(classify(5, { row: row(5), mark: mark(5, 'sending', SENDING_FRESH_MS / 60_000) }, NOW), 'unknown', 'at the limit it is no longer believed');
  is(classify(5, { row: row(5), mark: { rev: 5, how: 'sending', sent_at: 'not a date' } }, NOW), 'unknown', 'an unreadable time is never taken as fresh');

  // "A new draft": the window knows of none
  is(classify(null, { row: null, mark: null }, NOW), 'create', 'nothing there: make it');
  is(classify(null, { row: null, mark: mark(5) }, NOW), 'create', 'a brand-new email under a name that was used before: old marks do not matter');
  is(classify(null, { row: row(3), mark: null }, NOW), 'changed', 'a draft is there that this window never saw: it is not overwritten');
  is(classify(null, { row: row(3), mark: mark(3, 'sending', 0.1) }, NOW), 'changed', 'whatever the mark says');

  // Every combination: a save goes through ONLY when the stored version is the window's own and nothing says it was sent
  for (const base of [null, 1, 5, 9] as const) for (const r of [null, 1, 5, 9] as const) for (const m of [null, mark(1), mark(5), mark(9), mark(5, 'sending', 0.1), mark(5, 'sending', 60), mark(5, 'scheduled')]) {
    const v = classify(base, { row: r === null ? null : row(r), mark: m }, NOW);
    n++;
    if (v === 'ok') assert.ok(base !== null && r === base && !(m && m.rev >= base), `ok only for the window's own version: base ${base}, stored ${r}, mark ${JSON.stringify(m)}`);
    if (v === 'create') assert.ok(base === null && r === null, `create only when nothing is stored and the window knows of none: base ${base}, stored ${r}`);
    if (base !== null && m && m.rev >= base) assert.ok(['sent', 'sending', 'unknown'].includes(v), `a mark on this version or later always stops the save: base ${base}, stored ${r}, mark ${JSON.stringify(m)} gave ${v}`);
    if (base !== null && r !== null && r !== base) assert.notEqual(v, 'ok', 'a different stored version is never saved over');
  }

  // ═══ 2. A window that has not been reloaded (or a script): it names no version ═══
  is(classifyLegacy({ row: { rev: 5, v2: false }, mark: null }, NOW), 'overwrite', 'an older-style draft: exactly as before');
  is(classifyLegacy({ row: { rev: 5, v2: true }, mark: null }, NOW), 'newer', 'a draft saved by a reloaded window is never replaced by an old one');
  is(classifyLegacy({ row: { rev: 5, v2: true }, mark: mark(2) }, NOW), 'newer', 'whatever the marks say');
  is(classifyLegacy({ row: null, mark: null }, NOW), 'create', 'nothing there: it may create');
  is(classifyLegacy({ row: null, mark: mark(5, 'sent', 3) }, NOW), 'sent', 'sent three minutes ago: an old window may not bring it back');
  is(classifyLegacy({ row: null, mark: mark(5, 'scheduled', 600) }, NOW), 'sent', 'scheduled ten hours ago: the same');
  is(classifyLegacy({ row: null, mark: mark(5, 'sent', LEGACY_SENT_BLOCK_MS / 60_000 - 1) }, NOW), 'sent', 'just inside a day');
  is(classifyLegacy({ row: null, mark: mark(5, 'sent', LEGACY_SENT_BLOCK_MS / 60_000) }, NOW), 'create', 'after a day the name is free again');
  is(classifyLegacy({ row: { rev: 9, v2: false }, mark: mark(5, 'sent', 3) }, NOW), 'overwrite', 'an older-style draft already there is still an older-style draft');

  // ═══ 3. A send that says "this is version N of draft X" ═══
  is(classifyClaim(null, { row: row(5), mark: null }, NOW), 'none', 'no version named: not guarded here');
  is(classifyClaim(undefined, { row: null, mark: mark(5) }, NOW), 'none', 'the same');
  is(classifyClaim(5, { row: row(5), mark: null }, NOW), 'claim', 'the stored draft is the version being sent');
  is(classifyClaim(5, { row: row(6), mark: null }, NOW), 'changed', 'the draft was saved again somewhere else: old wording does not go out');
  is(classifyClaim(5, { row: null, mark: null }, NOW), 'gone', 'discarded somewhere else');
  is(classifyClaim(5, { row: null, mark: mark(5) }, NOW), 'sent', 'already sent from another window');
  is(classifyClaim(5, { row: null, mark: mark(5, 'scheduled') }, NOW), 'sent', 'already scheduled from another window');
  is(classifyClaim(5, { row: row(5), mark: mark(5, 'sending', 0.2) }, NOW), 'sending', 'another window pressed Send a moment ago');
  is(classifyClaim(5, { row: row(5), mark: mark(5, 'sending', 15) }, NOW), 'unknown', 'a send that never reported back: no blind retry');
  is(classifyClaim(9, { row: row(9), mark: mark(5) }, NOW), 'claim', 'the name was used for an earlier email: today\'s still goes');
  is(classifyClaim(5, { row: row(9), mark: mark(5) }, NOW), 'sent', 'the stale copy of the sent one does not, even with a new draft under the name');
  for (const rev of [1, 5, 9]) for (const r of [null, 1, 5, 9] as const) for (const m of [null, mark(1), mark(5), mark(9), mark(5, 'sending', 0.1), mark(5, 'sending', 60)]) {
    n++;
    if (classifyClaim(rev, { row: r === null ? null : row(r), mark: m }, NOW) === 'claim') assert.ok(r === rev && !(m && m.rev >= rev), `a send is let through only for the stored version with no mark on it: ${rev}, ${r}, ${JSON.stringify(m)}`);
  }

  // ═══ 4. "The same words" ═══
  const T = { subject: 'Lease terms', to: 'pat@example.com', moreTo: '', cc: '', bcc: '', bodyHtml: '<p>Hi Pat</p>' };
  is(sameDraftText(T, { ...T }), true, 'identical');
  is(sameDraftText(T, { ...T, bodyHtml: ' <p>Hi Pat</p>\n' }), true, 'space around the edges is not a change');
  for (const k of Object.keys(T) as Array<keyof typeof T>) is(sameDraftText(T, { ...T, [k]: T[k] + 'x' }), false, `a different ${k} is a change`);
  is(sameDraftText(T, { ...T, to: '', moreTo: 'pat@example.com' }), false, 'fields cannot swap places unnoticed');
  is(sameDraftText({ ...T, files: 'deal:f1' }, { ...T, files: 'deal:f1' }), true, 'the same attached documents');
  is(sameDraftText({ ...T, files: 'deal:f1' }, { ...T }), false, 'a document attached on one side only is a change');
  is(sameDraftText({ ...T, files: 'deal:f1' }, { ...T, files: 'deal:f2' }), false, 'a different attached document is a change');
  is(sameDraftText({ ...T, files: '' }, { ...T }), true, '"no documents" and "documents not tracked" are the same');

  // ═══ 5. One draft when the server\'s list arrives: what this browser does ═══
  const A = { ...T }, B = { ...T, bodyHtml: '<p>Hi Pat, new wording</p>' };
  const local = (updatedAt: number, text = A) => ({ updatedAt, text });
  const remote = (rev: number, updatedAt: number, text = A) => ({ rev, updatedAt, text });
  const S = (i: Partial<Parameters<typeof syncDecision>[0]>) => syncDecision({ local: null, meta: null, remote: null, mark: null, legacySynced: false, ...i }, NOW);
  is(S({}), { do: 'nothing' }, 'nothing anywhere');
  is(S({ remote: remote(5, 100) }), { do: 'take', rev: 5 }, 'a draft from another device arrives');
  // in step
  is(S({ local: local(100), meta: { rev: 5, syncedAt: 100 }, remote: remote(5, 100) }), { do: 'nothing' }, 'both sides have the same version and nothing unsaved');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, remote: remote(5, 100) }), { do: 'push', base: 5 }, 'this browser has newer text and the server has not moved: send it, naming version 5');
  // the server moved
  is(S({ local: local(100), meta: { rev: 5, syncedAt: 100 }, remote: remote(6, 300, B) }), { do: 'take', rev: 6 }, 'the other device saved and nothing unsaved is here: take it');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, remote: remote(6, 300, { ...T, bodyHtml: '<p>theirs</p>' }) }), { do: 'hold', kind: 'changed', rev: 6, at: 300 }, 'BOTH changed: nothing is overwritten, the person chooses');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, remote: remote(6, 300, B) }), { do: 'adopt', rev: 6 }, 'both changed to the same words: no question to ask');
  // gone from the server
  is(S({ local: local(100), meta: { rev: 5, syncedAt: 100 }, mark: mark(5) }), { do: 'drop' }, 'sent from another device, nothing unsaved here: this copy goes');
  is(S({ local: local(100), meta: { rev: 5, syncedAt: 100 } }), { do: 'drop' }, 'discarded on another device, nothing unsaved here: this copy goes');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, mark: mark(5) }), { do: 'hold', kind: 'sent', at: Date.parse(at(4)) }, 'sent elsewhere but this copy has unsaved text: kept, marked "already sent"');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, mark: mark(5, 'sending', 45) }), { do: 'hold', kind: 'unknown', at: Date.parse(at(45)) }, 'a send that never reported back');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 } }), { do: 'hold', kind: 'gone' }, 'discarded elsewhere but this copy has unsaved text: kept, the person chooses');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, mark: mark(4) }), { do: 'hold', kind: 'gone' }, 'a mark about an older draft of the same name does not make it "sent"');
  is(S({ local: local(100), meta: { rev: 5, syncedAt: 100 }, mark: mark(5, 'sending', 0.1) }), { do: 'nothing' }, 'on its way out right now: look again in a moment');
  is(S({ local: local(200, B), meta: { rev: 5, syncedAt: 100 }, mark: mark(5, 'sending', 0.1) }), { do: 'nothing' }, 'the same with unsaved text');
  // never reached the server
  is(S({ local: local(200), meta: { rev: null, syncedAt: null } }), { do: 'push', base: null }, 'written offline: send it up as a new draft');
  is(S({ local: local(200), meta: { rev: null, syncedAt: null }, mark: mark(5) }), { do: 'push', base: null }, 'a new email under a name that was used before');
  is(S({ local: local(200, B), meta: { rev: null, syncedAt: null }, remote: remote(3, 100) }), { do: 'hold', kind: 'changed', rev: 3, at: 100 }, 'a draft this copy never saw is under its name: not overwritten');
  // first run after the guard shipped: this browser has copies but no memory of versions
  is(S({ local: local(100), remote: remote(5, 150, B) }), { do: 'take', rev: 5 }, 'first run: the server\'s copy is newer and different: take it (the old rule, and nothing newer is here to lose)');
  is(S({ local: local(100), remote: remote(5, 100, B) }), { do: 'take', rev: 5 }, 'first run: same moment');
  is(S({ local: local(100), remote: remote(5, 150) }), { do: 'adopt', rev: 5 }, 'first run: the usual case, the same words on both sides: just remember the version');
  is(S({ local: local(100), remote: remote(5, 50, A) }), { do: 'adopt', rev: 5 }, 'first run: same words on both sides');
  is(S({ local: local(200, B), remote: remote(5, 100) }), { do: 'hold', kind: 'changed', rev: 5, at: 100 }, 'first run: this copy is newer AND different: asked, not overwritten');
  is(S({ local: local(200), legacySynced: true }), { do: 'drop' }, 'first run: it had been on the server and is gone (the old rule)');
  is(S({ local: local(200), legacySynced: false }), { do: 'push', base: null }, 'first run: it was only ever here: send it up');

  // The promise in one line: text the server has not got is never thrown away or replaced by a sync.
  let tried = 0;
  for (const lu of [100, 200]) for (const lt of [A, B]) for (const meta of [null, { rev: null, syncedAt: null }, { rev: 5, syncedAt: 100 }, { rev: 5, syncedAt: null }, { rev: 7, syncedAt: 200 }] as const)
    for (const rem of [null, remote(5, 100), remote(6, 300, B), remote(7, 50, { ...T, subject: 'Other' })]) for (const m of [null, mark(5), mark(9), mark(5, 'sending', 0.1), mark(5, 'sending', 90)]) for (const legacySynced of [false, true]) {
      const act = syncDecision({ local: local(lu, lt), meta, remote: rem, mark: m, legacySynced }, NOW);
      tried++;
      const unsaved = meta ? lu !== meta.syncedAt : true;
      const sameWords = !!rem && sameDraftText(lt, rem.text);
      if (act.do === 'take') assert.ok(!unsaved || (!meta && lu <= rem!.updatedAt), `a newer version replaces this copy only when nothing unsaved is here (or, first run, the server's is newer): ${JSON.stringify({ lu, meta, rem, m })}`);
      if (act.do === 'drop') assert.ok(!unsaved || (!meta && legacySynced), `this copy is forgotten only when nothing unsaved is here: ${JSON.stringify({ lu, meta, rem, m, legacySynced })}`);
      if (act.do === 'push') assert.ok(!rem || (meta !== null && meta.rev === rem.rev), `text is sent up only when the server has not moved: ${JSON.stringify({ lu, meta, rem })}`);
      if (act.do === 'push' && rem) assert.equal(act.base, rem.rev, 'and it names the version it started from');
      if (act.do === 'adopt') assert.ok(sameWords, 'versions are only matched up when the words are the same');
      if (unsaved && rem && meta && meta.rev !== rem.rev && !sameWords) assert.equal(act.do, 'hold', `both changed: always asked: ${JSON.stringify({ lu, meta, rem })}`);
    }
  n += tried;

  console.log(`draft-guard: ok (${n} checks)`);
})().catch(e => { console.error(e); process.exit(1); });
