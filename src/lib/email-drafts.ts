// Email drafts. The browser keeps a local copy (so the composer can restore instantly, offline, and even before
// the server table exists) and mirrors it to /api/crm/email-drafts so a draft started on the phone shows up on
// the desktop. Local is the cache; the server is the shared truth once the table is in place.
//
// The draft guard (lib/draft-guard.ts): nothing here ever overwrites a draft blindly. Each saved draft has a version on the server;
// this browser remembers, per draft, the version its copy started from, and every save and discard says so. If the stored draft is
// a different version, or that version was sent, the server changes nothing and the copy here is put "on hold" until the person
// chooses (the email window shows the choice). Text the server has not got is never dropped by a sync.
import { sameDraftText, syncDecision, type DraftText, type GuardMark, type LocalMeta } from '@/lib/draft-guard';

export type DraftContext = {
  kind: 'deal' | 'contact' | 'dock';
  id?: string;        // deal id / contact id
  label?: string;     // "Nick Medeiros" — shown in the Drafts list
  replyToId?: string; // crm_deal_emails row being replied to, so a resumed reply stays in its thread
  // CRM documents attached to the draft (from Deal docs / the property or contact), so they are still attached when you come back to it.
  // Files picked from your computer can't be kept in a draft.
  // This copy was opened from a draft in Gmail. `copied` = that draft's files are among `files` here; without it they are copied
  // from Gmail when the copy is reopened.
  gmail?: { draftId: string; copied?: boolean };
  files?: Array<{ kind: string; id: string; name: string; size: number | null; type: string; sub?: string }>;
  // Set by the server on a draft the CRM wrote by itself and nobody has opened yet (lib/system-drafts.ts). The email window never sets it.
  auto?: { by: string; sum: string };
};
export type EmailDraft = {
  key: string; subject: string; to: string; moreTo: string; cc: string; bcc: string;
  bodyHtml: string; context: DraftContext; updatedAt: number;
};

/** Why a copy of a draft may not be saved or sent until the person chooses. */
export type DraftHold =
  | { kind: 'changed'; rev: number; at: number }             // a different version is stored: changed somewhere else
  | { kind: 'sent' | 'unknown'; at: number; how?: string }   // already sent or scheduled / a send that never reported back
  | { kind: 'gone' };                                        // discarded somewhere else
type Meta = LocalMeta & { hold?: DraftHold; del?: true };
/** A draft as the server has it right now. */
export type ServerDraft = { rev: number; updatedAt: number; draft: EmailDraft };
export type PushResult = { ok: true; rev: number } | { ok: false; hold: DraftHold } | { ok: false; retry: true };
/** What windows tell each other about a draft (same browser: other tabs and this page). */
export type DraftEvent = { t: 'saved' | 'sent' | 'discarded' | 'open' | 'here' | 'closed'; key: string; by: string; rev?: number | null; at?: number };

const LOCAL = 'crm_email_drafts_v2';
const META = 'crm_email_drafts_meta_v1';   // new with the guard; windows not reloaded since do not read it
// Kept up to date only for windows that have not been reloaded since the guard shipped and share this browser's storage.
const SYNCED = 'crm_email_drafts_synced_v2';
const PENDING_DEL = 'crm_email_drafts_pending_delete_v2';
const EVENT = 'crm-drafts-changed';
const CHANNEL = 'crm-drafts';
// A draft being typed right now is saved by its own window; a sync only sends up text that has sat unsent this long.
const SYNC_PUSH_AFTER_MS = 15_000;

let authToken = '';
let serverReady: boolean | null = null; // null = not asked yet, false = table not created yet

export function setDraftAuth(token: string | undefined) { authToken = token ?? ''; }
export const draftsServerReady = () => serverReady;

const readJson = <T,>(k: string, fallback: T): T => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v && typeof v === 'object' ? v as T : fallback; } catch { return fallback; } };
const writeJson = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };
const readAll = (): Record<string, EmailDraft> => readJson<Record<string, EmailDraft>>(LOCAL, {});
const writeAll = (m: Record<string, EmailDraft>) => writeJson(LOCAL, m);
const readMeta = (): Record<string, Meta> => readJson<Record<string, Meta>>(META, {});
const writeMeta = (m: Record<string, Meta>) => writeJson(META, m);
const readList = (k: string): string[] => { const v = readJson<unknown>(k, []); return Array.isArray(v) ? v.map(String) : []; };
const writeList = (k: string, v: string[]) => writeJson(k, [...new Set(v)]);
const changed = () => { try { window.dispatchEvent(new Event(EVENT)); } catch { /* ignore */ } };
const headers = (): Record<string, string> => (authToken ? { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' });
/** What a draft says: its words and which CRM documents are attached. Two copies with the same answer are the same draft. */
export const draftFilesKey = (files: Array<{ kind: string; id: string }> | undefined | null): string => (files ?? []).map(f => `${f.kind}:${f.id}`).join(',');
const textOf = (d: EmailDraft): DraftText => ({ subject: d.subject, to: d.to, moreTo: d.moreTo, cc: d.cc, bcc: d.bcc, bodyHtml: d.bodyHtml, files: draftFilesKey(d.context?.files) });

// ── windows talking to each other ────────────────────────────────────────────────────────────────────────────────────────────
const eventListeners = new Set<(e: DraftEvent) => void>();
let channel: BroadcastChannel | null | undefined;
const isEvent = (v: unknown): v is DraftEvent => !!v && typeof v === 'object' && typeof (v as DraftEvent).key === 'string' && typeof (v as DraftEvent).by === 'string'
  && ['saved', 'sent', 'discarded', 'open', 'here', 'closed'].includes((v as DraftEvent).t);
function openChannel() {
  if (channel !== undefined || typeof window === 'undefined') return;
  try {
    channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
    if (channel) channel.onmessage = ev => { if (isEvent(ev.data)) { const e = ev.data; eventListeners.forEach(cb => { try { cb(e); } catch { /* one listener must not stop the rest */ } }); } };
  } catch { channel = null; }
  // Another tab changed the stored drafts: lists here are out of date.
  window.addEventListener('storage', ev => { if (ev.key === LOCAL || ev.key === META) changed(); });
}
/** Tell every other email window (this page and other tabs of this browser) what just happened to a draft. */
export function announceDraft(e: DraftEvent) {
  openChannel();
  eventListeners.forEach(cb => { try { cb(e); } catch { /* ignore */ } });
  try { channel?.postMessage(e); } catch { /* the channel is closed: other tabs find out when they next save or come to the front */ }
}
export function onDraftEvent(cb: (e: DraftEvent) => void): () => void {
  openChannel();
  eventListeners.add(cb);
  return () => { eventListeners.delete(cb); };
}

export function onDraftsChanged(cb: () => void): () => void {
  openChannel();
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}

export function getDraft(key: string): EmailDraft | null { return readAll()[key] ?? null; }
export function listDrafts(): EmailDraft[] { return Object.values(readAll()).sort((a, b) => b.updatedAt - a.updatedAt); }
/** The server version this browser's copy started from (null: it has never been on the server as far as this browser knows). */
export function draftRev(key: string): number | null { const m = readMeta()[key]; return m && !m.del ? m.rev : null; }
/** Set when a copy here is waiting for the person to choose (shown as a note on the Drafts list; the email window asks the server afresh). */
export function draftHold(key: string): DraftHold | null { return readMeta()[key]?.hold ?? null; }
/** True when the copy here holds text the server has not got. */
export function draftUnsynced(key: string): boolean { const d = readAll()[key], m = readMeta()[key]; return !!d && (!m || d.updatedAt !== m.syncedAt); }

const toBody = (d: EmailDraft, base: number | null) => ({ draft_key: d.key, subject: d.subject, to: d.to, more_to: d.moreTo, cc: d.cc, bcc: d.bcc, body_html: d.bodyHtml, context: d.context, base });
type RemoteRow = { draft_key: string; subject: string; to_emails: string; more_to: string; cc_emails: string; bcc_emails: string; body_html: string; context: DraftContext | null; updated_at: string; rev: number };
const fromRow = (r: RemoteRow): ServerDraft => {
  const t = new Date(r.updated_at).getTime();
  // The server's own stamp on the context is not part of the draft.
  const ctx = { ...(r.context ?? { kind: 'dock' }) } as DraftContext & { v?: unknown }; delete ctx.v;
  return { rev: Number(r.rev), updatedAt: t, draft: { key: r.draft_key, subject: r.subject ?? '', to: r.to_emails ?? '', moreTo: r.more_to ?? '', cc: r.cc_emails ?? '', bcc: r.bcc_emails ?? '', bodyHtml: r.body_html ?? '', context: ctx, updatedAt: t } };
};
const holdFrom = (j: { code?: string; at?: string; how?: string; draft?: RemoteRow }): DraftHold | null => {
  if (j.code === 'CHANGED' && j.draft) return { kind: 'changed', rev: Number(j.draft.rev), at: new Date(j.draft.updated_at).getTime() };
  if (j.code === 'SENT' || j.code === 'UNKNOWN') return { kind: j.code === 'SENT' ? 'sent' : 'unknown', at: j.at ? new Date(j.at).getTime() : Date.now(), how: j.how };
  if (j.code === 'GONE') return { kind: 'gone' };
  return null;
};

/**
 * Write this browser's copy of a draft (instant, works offline). `base` = the server version the text started from, when the caller
 * tracks that itself (the email window does); otherwise the copy keeps the version it already had.
 */
export function writeLocalDraft(d: Omit<EmailDraft, 'updatedAt'>, opts: { base?: number | null } = {}): EmailDraft {
  const all = readAll();
  // The stamp is how "holds text the server has not got" is told, so no two writes of a draft may ever carry the same one.
  const full: EmailDraft = { ...d, updatedAt: Math.max(Date.now(), (all[d.key]?.updatedAt ?? 0) + 1) };
  all[d.key] = full; writeAll(all);
  const meta = readMeta(); const cur = meta[d.key];
  const base = opts.base !== undefined ? opts.base : cur && !cur.del ? cur.rev : null;
  // Same line of versions as before: it stays "in step up to syncedAt". A different one (another window's copy was here): nothing is known to be in step.
  meta[d.key] = cur && !cur.del && cur.rev === base ? { rev: base, syncedAt: cur.syncedAt } : { rev: base, syncedAt: null };
  writeMeta(meta);
  writeList(PENDING_DEL, readList(PENDING_DEL).filter(k => k !== d.key)); // written again after a delete: it is wanted
  changed();
  return full;
}

// One request at a time per draft: a second save waits for the first, so it can name the version the first one made.
const chains = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, job: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(job, job);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}
/** Resolves once nothing is being saved for this draft any more. */
export function draftSettled(key: string): Promise<void> { return (chains.get(key) ?? Promise.resolve()).then(() => undefined, () => undefined); }

/**
 * Send this browser's copy of a draft to the server, naming the version it started from. `base` given = the caller tracks versions
 * itself (the email window); otherwise the version this browser remembers. Nothing is overwritten on the server unless that version
 * is still the stored one. `by` identifies the window, so other windows can tell their own saves from someone else's.
 */
export function pushDraft(key: string, opts: { base?: number | null; by?: string; keepalive?: boolean } = {}): Promise<PushResult> {
  return inTurn(key, async (): Promise<PushResult> => {
    const d = readAll()[key];
    if (!d || serverReady === false) return { ok: false, retry: true };
    const before = readMeta()[key];
    const base = opts.base !== undefined ? opts.base : before && !before.del ? before.rev : null;
    const body = JSON.stringify(toBody(d, base));
    let r: Response; let j: { ok?: boolean; rev?: number; setup_needed?: boolean; code?: string; at?: string; how?: string; draft?: RemoteRow };
    try {
      // keepalive lets a save that starts as the page closes still arrive; browsers only allow it for small requests.
      r = await fetch('/api/crm/email-drafts', { method: 'PUT', headers: headers(), body, ...(opts.keepalive && body.length < 60_000 ? { keepalive: true } : {}) });
      j = await r.json().catch(() => ({}));
    } catch { return { ok: false, retry: true }; } // offline: the copy here still has it; the next save or sync sends it
    if (j?.setup_needed) { serverReady = false; return { ok: false, retry: true }; }
    const settle = (rev: number) => {
      const meta = readMeta(); meta[key] = { rev, syncedAt: d.updatedAt }; writeMeta(meta);
      writeList(SYNCED, [...readList(SYNCED), key]);
    };
    if (r.ok && typeof j.rev === 'number') {
      serverReady = true; settle(j.rev);
      announceDraft({ t: 'saved', key, by: opts.by ?? '', rev: j.rev, at: Date.now() });
      changed();
      return { ok: true, rev: j.rev };
    }
    if (r.status !== 409) return { ok: false, retry: true };
    if (j.code === 'CHANGED' && j.draft) {
      // "Changed" by a copy that says exactly what was just sent, or what this browser holds now, is this draft's own text arriving
      // by another road (another tab of this browser sent it up): not a conflict. Remember the version and carry on.
      const theirs = fromRow(j.draft); const now = readAll()[key];
      if (sameDraftText(textOf(theirs.draft), textOf(d)) || (now && sameDraftText(textOf(theirs.draft), textOf(now)))) {
        const meta = readMeta(); meta[key] = { rev: theirs.rev, syncedAt: now && sameDraftText(textOf(theirs.draft), textOf(now)) ? now.updatedAt : d.updatedAt }; writeMeta(meta);
        return { ok: true, rev: theirs.rev };
      }
    }
    const hold = holdFrom(j);
    if (!hold) return { ok: false, retry: true };   // SENDING: on its way out from another window; ask again shortly
    const meta = readMeta(); meta[key] = { rev: base, syncedAt: meta[key]?.rev === base ? meta[key].syncedAt ?? null : null, hold }; writeMeta(meta);
    changed();
    return { ok: false, hold };
  });
}

/** Save a draft from somewhere that does not track versions itself (the Drafts list's Undo): the version this browser remembers is used. */
export function saveDraft(d: Omit<EmailDraft, 'updatedAt'>) {
  writeLocalDraft(d);
  void pushDraft(d.key);
}

/**
 * Throw a draft away here and on the server. Only the version this copy started from is removed there: one changed somewhere else
 * since then stays, and comes back at the next sync. `reason: 'sent'` = the email went out (other windows are told so).
 */
export function deleteDraft(key: string, opts: { base?: number | null; by?: string; reason?: 'sent' | 'discarded' } = {}) {
  const all = readAll(); const meta = readMeta(); const cur = meta[key];
  const had = key in all;
  const base = opts.base !== undefined ? opts.base : cur && !cur.del ? cur.rev : null;
  if (!had && base === null) return;
  delete all[key]; writeAll(all);
  writeList(SYNCED, readList(SYNCED).filter(k => k !== key));
  if (base === null || serverReady === false) { delete meta[key]; writeMeta(meta); }
  else { meta[key] = { rev: base, syncedAt: null, del: true }; writeMeta(meta); writeList(PENDING_DEL, [...readList(PENDING_DEL), key]); }
  changed();
  announceDraft({ t: opts.reason === 'sent' ? 'sent' : 'discarded', key, by: opts.by ?? '', rev: base, at: Date.now() });
  if (base !== null && serverReady !== false) void serverDelete(key);
}

/** Forget this browser's copy only (the server is not asked to remove anything): for a copy of something already sent or discarded elsewhere. */
export function dropLocalDraft(key: string) {
  const all = readAll(); const meta = readMeta();
  if (!(key in all) && !(key in meta)) return;
  delete all[key]; writeAll(all);
  if (!meta[key]?.del) { delete meta[key]; writeMeta(meta); }
  writeList(SYNCED, readList(SYNCED).filter(k => k !== key));
  changed();
}

// Ask the server to drop a draft; only when it answers is the delete forgotten. A timeout leaves it queued, so the
// next sync retries it instead of pulling the discarded draft back from the server.
function serverDelete(key: string): Promise<void> {
  return inTurn(key, async () => {
    const m = readMeta()[key];
    if (!m?.del) return;
    const forget = () => { const meta = readMeta(); if (meta[key]?.del) { delete meta[key]; writeMeta(meta); } writeList(PENDING_DEL, readList(PENDING_DEL).filter(k => k !== key)); };
    try {
      const r = await fetch(`/api/crm/email-drafts?key=${encodeURIComponent(key)}&base=${m.rev === null ? 'null' : m.rev}`, { method: 'DELETE', headers: headers() });
      if (r.ok) { forget(); return; }
      if (r.status !== 409) return;
      const j = await r.json().catch(() => ({})) as { code?: string };
      // Changed somewhere else after this copy was made: that newer draft is not the one that was discarded. It stays, and the next sync shows it.
      if (j.code === 'CHANGED') { forget(); changed(); }
    } catch { /* offline or timed out — stays queued */ }
  });
}

/** One draft exactly as the server has it now, with whether its latest version was sent. Null when the server could not be asked. */
export async function fetchDraft(key: string): Promise<{ row: ServerDraft | null; mark: GuardMark } | null> {
  if (!authToken || serverReady === false) return null;
  try {
    const r = await fetch(`/api/crm/email-drafts?key=${encodeURIComponent(key)}`, { headers: headers(), cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json() as { draft?: RemoteRow | null; mark?: { rev: number; sent_at: string; how: string } | null };
    return { row: j.draft ? fromRow(j.draft) : null, mark: j.mark ? { rev: Number(j.mark.rev), sent_at: String(j.mark.sent_at), how: String(j.mark.how) } : null };
  } catch { return null; }
}

/** Replace this browser's copy with the server's version (the person chose "Load that version", or nothing unsaved was here). */
export function takeServerDraft(key: string, s: ServerDraft) {
  const all = readAll(); all[key] = s.draft; writeAll(all);
  const meta = readMeta(); meta[key] = { rev: s.rev, syncedAt: s.updatedAt }; writeMeta(meta);
  writeList(SYNCED, [...readList(SYNCED), key]);
  changed();
}

// Keys with an email window open on them in this page: their window saves them, a sync leaves them alone.
const openHere = new Map<string, number>();
export function holdDraftOpen(key: string): () => void {
  openHere.set(key, (openHere.get(key) ?? 0) + 1);
  return () => { const n = (openHere.get(key) ?? 1) - 1; if (n > 0) openHere.set(key, n); else openHere.delete(key); };
}

// Bring this browser's copies and the server's into step. Takes a newer server version only where nothing unsaved is here; sends up
// text the server has not got only where the server has not moved; and where both changed, changes nothing and leaves the choice to
// the person. Safe to call often.
let syncing: Promise<void> | null = null;
export function syncDrafts(): Promise<void> {
  if (!syncing) syncing = runSync().finally(() => { syncing = null; });
  return syncing;
}
async function runSync(): Promise<void> {
  if (!authToken) return;
  openChannel();
  await Promise.all(Object.entries(readMeta()).filter(([, m]) => m.del).map(([k]) => serverDelete(k)));
  try {
    const r = await fetch('/api/crm/email-drafts', { headers: headers(), cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json() as { setup_needed?: boolean; drafts?: RemoteRow[]; sent?: Array<{ draft_key: string; rev: number; sent_at: string; how: string }> };
    if (j.setup_needed) { serverReady = false; return; }
    serverReady = true;
    const remote = new Map((j.drafts ?? []).map(d => [d.draft_key, fromRow(d)] as const));
    const marks = new Map((j.sent ?? []).map(m => [m.draft_key, { rev: Number(m.rev), sent_at: m.sent_at, how: m.how }] as const));
    // Read the stored copies only now, after the wait for the server, so a save made meanwhile is seen.
    const local = readAll(); const meta = readMeta();
    const legacy = new Set(readList(SYNCED));
    const toPush: Array<{ key: string; base: number | null }> = [];
    let dirty = false;
    for (const key of new Set([...remote.keys(), ...Object.keys(local)])) {
      const m = meta[key];
      if (m?.del) continue; // discarded here; the server has not caught up yet
      const mine = local[key] ?? null, theirs = remote.get(key) ?? null;
      const act = syncDecision({
        local: mine ? { updatedAt: mine.updatedAt, text: textOf(mine) } : null,
        meta: m ? { rev: m.rev, syncedAt: m.syncedAt } : null,
        remote: theirs ? { rev: theirs.rev, updatedAt: theirs.updatedAt, text: textOf(theirs.draft) } : null,
        mark: marks.get(key) ?? null,
        legacySynced: legacy.has(key),
      });
      if (act.do === 'take' && theirs) { local[key] = theirs.draft; meta[key] = { rev: theirs.rev, syncedAt: theirs.updatedAt }; legacy.add(key); dirty = true; }
      else if (act.do === 'adopt' && mine) { meta[key] = { rev: act.rev, syncedAt: mine.updatedAt }; legacy.add(key); dirty = true; }
      else if (act.do === 'drop') { delete local[key]; delete meta[key]; legacy.delete(key); dirty = true; }
      else if (act.do === 'hold') {
        const hold: DraftHold = act.kind === 'changed' ? { kind: 'changed', rev: act.rev, at: act.at } : act.kind === 'gone' ? { kind: 'gone' } : { kind: act.kind, at: act.at, how: marks.get(key)?.how };
        if (JSON.stringify(m?.hold) !== JSON.stringify(hold)) { meta[key] = { rev: m?.rev ?? null, syncedAt: m?.syncedAt ?? null, hold }; dirty = true; }
      }
      else {
        // In step again, or about to be sent up: an old note about a clash no longer applies.
        if (m?.hold) { meta[key] = { rev: m.rev, syncedAt: m.syncedAt }; dirty = true; }
        if (act.do === 'push' && mine && !openHere.has(key) && Date.now() - mine.updatedAt > SYNC_PUSH_AFTER_MS) {
          if (!m) meta[key] = { rev: act.base, syncedAt: null };
          toPush.push({ key, base: act.base });
        }
        if (theirs) legacy.add(key);
      }
    }
    writeAll(local); writeMeta(meta); writeList(SYNCED, [...legacy]);
    if (dirty) changed();
    await Promise.all(toPush.map(p => pushDraft(p.key, { base: p.base })));
  } catch { /* offline — try again next time */ }
}
