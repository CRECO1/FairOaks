// The draft guard's rules, in one place and with no database or browser in them, so every case can be tested (scripts/draft-guard.test.ts).
//
// Every saved draft has a version number (crm_email_drafts.rev) that the database raises on every save and never reuses. A window
// that edits a draft remembers the version its text started from (its "base") and says so when it saves, discards or sends:
//   · the stored draft is still that version  → go ahead;
//   · it is a different version               → someone changed it somewhere else: nothing is overwritten, the person chooses;
//   · it is gone and that version was sent    → "Already sent": it cannot go out again from the stale copy;
//   · it is gone and was not sent             → it was discarded somewhere else.
// "Sent" is known from crm_email_draft_sent, which records which version of which draft was sent or scheduled (a "mark").
//
// These functions only pick the answer. What makes it safe when two saves land in the same moment is the write itself, which is
// always conditional on the version (see draft-guard-server.ts).

export type GuardRow = { rev: number } | null;
/** The mark with the highest version for this draft, if any. */
export type GuardMark = { rev: number; sent_at: string; how: string } | null;
export type GuardState = { row: GuardRow; mark: GuardMark };

/** How long a "being sent" mark is believed before it is treated as a send that died half way (a send takes seconds). */
export const SENDING_FRESH_MS = 2 * 60_000;
/** A window that has not been reloaded may not bring back a draft sent this recently. */
export const LEGACY_SENT_BLOCK_MS = 24 * 3_600_000;

export type Verdict =
  | 'ok'        // the stored draft is the version this window has: save over it
  | 'create'    // no draft under this name and the window knows of none: make it
  | 'changed'   // a different version is stored: changed somewhere else
  | 'gone'      // nothing stored and it was not sent: discarded somewhere else
  | 'sent'      // this version (or a later one) was sent or scheduled
  | 'sending'   // it is being sent from another window right now
  | 'unknown';  // a send of it started and never reported back: it may have gone out

/** What a mark says about a window whose text started from version `base`. Null when the mark is about an older draft of the same name. */
function markSays(base: number, mark: GuardMark, nowMs: number): 'sent' | 'sending' | 'unknown' | null {
  if (!mark || mark.rev < base) return null;
  if (mark.how !== 'sending') return 'sent';
  const age = nowMs - Date.parse(mark.sent_at);
  return Number.isFinite(age) && age < SENDING_FRESH_MS ? 'sending' : 'unknown';
}

/**
 * A save or discard from a window that knows the guard. `base` is the version its text started from; null means "as far as this
 * window knows there is no draft under this name" (a brand-new email, or "Keep as a new draft").
 */
export function classify(base: number | null, s: GuardState, nowMs = Date.now()): Verdict {
  if (base === null) return s.row ? 'changed' : 'create';
  const m = markSays(base, s.mark, nowMs);
  if (m) return m;
  if (!s.row) return 'gone';
  return s.row.rev === base ? 'ok' : 'changed';
}

export type LegacyVerdict =
  | 'overwrite' // an older-style draft is stored: behave exactly as before
  | 'create'    // nothing stored: make it
  | 'newer'     // the stored draft was saved by a window that knows the guard: an old window may not replace or remove it
  | 'sent';     // nothing stored because it was sent in the last day: an old window may not bring it back

/** A save from a window that has not been reloaded since the guard shipped, or from a script: it names no version at all. */
export function classifyLegacy(s: { row: ({ rev: number; v2: boolean }) | null; mark: GuardMark }, nowMs = Date.now()): LegacyVerdict {
  if (s.row) return s.row.v2 ? 'newer' : 'overwrite';
  if (s.mark && nowMs - Date.parse(s.mark.sent_at) < LEGACY_SENT_BLOCK_MS) return 'sent';
  return 'create';
}

export type ClaimVerdict =
  | 'none'      // the send names no draft version: nothing to guard (a quick reply, the Copilot, an old window)
  | 'claim'     // the stored draft is the version being sent: mark it "being sent" and go
  | 'changed' | 'gone' | 'sent' | 'sending' | 'unknown';

/** A send that says "this is version `rev` of draft X". Decides whether it may try to claim that version. */
export function classifyClaim(rev: number | null | undefined, s: GuardState, nowMs = Date.now()): ClaimVerdict {
  if (rev === null || rev === undefined) return 'none';
  const m = markSays(rev, s.mark, nowMs);
  if (m) return m;
  if (!s.row) return 'gone';
  return s.row.rev === rev ? 'claim' : 'changed';
}

/** True when two copies of a draft say the same thing (so "changed somewhere else" is not worth asking about). */
/** `files` = the CRM documents attached to the draft, as one string. Optional: a caller that does not track them leaves it out on both sides. */
export type DraftText = { subject: string; to: string; moreTo: string; cc: string; bcc: string; bodyHtml: string; files?: string };
export function sameDraftText(a: DraftText, b: DraftText): boolean {
  const n = (v: string) => String(v ?? '').trim();
  return n(a.subject) === n(b.subject) && n(a.to) === n(b.to) && n(a.moreTo) === n(b.moreTo) && n(a.cc) === n(b.cc) && n(a.bcc) === n(b.bcc) && n(a.files ?? '') === n(b.files ?? '') && n(a.bodyHtml) === n(b.bodyHtml);
}

// ── The browser's side: what to do with one draft when the server's list arrives ──────────────────────────────────────────────

/** What this browser remembers about its copy of a draft. */
export type LocalMeta = {
  /** The server version this copy started from; null = it has never been on the server as far as this browser knows. */
  rev: number | null;
  /** The copy's own "last changed" stamp at the moment it matched version `rev`. A different stamp now = it holds text the server has not got. */
  syncedAt: number | null;
};
export type SyncInput = {
  local: { updatedAt: number; text: DraftText } | null;
  meta: LocalMeta | null;
  remote: { rev: number; updatedAt: number; text: DraftText } | null;
  /** The newest sent mark for this draft name, if the server listed one. */
  mark: GuardMark;
  /** Before the guard: this browser's old list of "this draft has been on the server". Only used for a copy with no `meta` yet. */
  legacySynced: boolean;
};
export type SyncAction =
  | { do: 'nothing' }
  | { do: 'take'; rev: number }                       // replace this browser's copy with the server's (nothing unsaved is lost)
  | { do: 'adopt'; rev: number }                      // same words on both sides: just remember the server's version
  | { do: 'push'; base: number | null }               // this browser has newer text and the server has not moved: send it
  | { do: 'drop' }                                    // sent or discarded elsewhere and nothing unsaved here: forget this copy
  | { do: 'hold'; kind: 'changed'; rev: number; at: number }
  | { do: 'hold'; kind: 'sent' | 'unknown'; at: number }
  | { do: 'hold'; kind: 'gone' };

/** One draft, both sides known: the single decision. Never answers 'take' or 'drop' while this browser holds text the server has not got. */
export function syncDecision(i: SyncInput, nowMs = Date.now()): SyncAction {
  const { local, meta, remote } = i;
  if (!local) return remote ? { do: 'take', rev: remote.rev } : { do: 'nothing' };
  const dirty = meta ? local.updatedAt !== meta.syncedAt : true;

  if (remote) {
    if (meta && meta.rev === remote.rev) return dirty ? { do: 'push', base: remote.rev } : { do: 'nothing' };
    if (sameDraftText(local.text, remote.text)) return { do: 'adopt', rev: remote.rev };
    if (meta) return dirty ? { do: 'hold', kind: 'changed', rev: remote.rev, at: remote.updatedAt } : { do: 'take', rev: remote.rev };
    // No memory of this copy yet (first run after the guard shipped). The old rule was "the newer clock wins"; keep the half of it that
    // cannot lose anything (the server's copy is newer: take it) and ask about the other half instead of overwriting.
    return local.updatedAt <= remote.updatedAt ? { do: 'take', rev: remote.rev } : { do: 'hold', kind: 'changed', rev: remote.rev, at: remote.updatedAt };
  }

  // Nothing on the server under this name.
  if (!meta) return i.legacySynced ? { do: 'drop' } : { do: 'push', base: null };   // old rule: once synced and now gone = removed elsewhere
  if (meta.rev === null) return { do: 'push', base: null };                          // never reached the server: send it
  const m = markSays(meta.rev, i.mark, nowMs);
  if (!dirty) return m === 'sending' ? { do: 'nothing' } : { do: 'drop' };
  if (m === 'sending') return { do: 'nothing' };                                      // ask again in a moment
  if (m) return { do: 'hold', kind: m, at: Date.parse(i.mark!.sent_at) };
  return { do: 'hold', kind: 'gone' };
}
