'use client';

/**
 * SheetEditor — a Google-Sheets-style spreadsheet in My Drive that teammates edit together in real time.
 *
 * Same plumbing as LiveDocEditor: a Yjs document owned by the module-level registry, live traffic over the private Realtime
 * channel `drive-doc:<id>`, durable saves merged by /api/crm/drive/doc-state/<id>. The cells live in the `tabs` map of that
 * document (see lib/drive-sheet.ts); formats, dropdown/checkbox rules, notes and conditional-format rules live in doc-level maps.
 * The grid is drawn here (only the visible rows are rendered) with frozen rows + columns, filters, find & replace, a right-click
 * menu, autofill, formulas that follow when rows move, and CSV / Excel download.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as Y from 'yjs';
import { fromBase64, toBase64 } from 'lib0/buffer';
import { createClient } from '@/lib/supabase/client';
import { acquireDoc, releaseDoc, type CollabHandle } from '@/lib/collab/doc-registry';
import type { CollabStatus } from '@/lib/collab/supabase-yjs-provider';
import type { DriveDoc } from '@/lib/drive-types';
import {
  Evaluator, FONT_FAMILIES, FUNCTION_DOCS, IMPORT_RE, MAX_COLS, MAX_ROWS, SheetError, addr, adjustFormula, applyFeed, buildPivot, cellKey, chartList, checkValid, colIndex, colName, condList, condMatch, csvEscape, extMap, fmtMap, fontCss, formatVal, getNote, getValid, hasRichMarks, listTabs, lockList, mergeList, mkey, newId, newTabMap, cloneTabMap, parseRich, readRangeFromDoc, refsIn, stripRich, formulaContext,
  notesMap, parseKey, patchFmt, renameTabRefs, shiftFormula, shiftMeta, swapCols, swapRows, tBold, tCells, tCols, tabGrid, tabsMap, validMap,
  type CellFmt, type CondOp, type CondRule, type ChartDef, type FeedData, type LockRange, type MergeRange, type NoteInfo, type PivotDef, type TabInfo, type ValidRule, type Val,
} from '@/lib/drive-sheet';
import { Frame, btnStyle, colorFor, iconBtn } from './DocChrome';
import { ActivityPanel, CellCommentsPanel, parseCellAnchor } from './DocPanel';
import type { DriveComment } from '@/lib/drive-types';
import SendToCrmDialog from './SheetCrm';
import { OverflowRow, CommandPalette, CondDialog, DedupeDialog, Divider, FunctionsDialog, HistoryDialog, Ico, Item, MenuLabel, Modal, NoteDialog, Palette, Pop, PivotDialog, ProtectDialog, SHEET_CSS, ShortcutsDialog, SplitDialog, TBtn, TSep, ValidDialog, type Command, type LockInfo, type PivotForm } from './SheetParts';
import { ChartDialog, ChartSvg, type ChartData } from './SheetChart';
import { sheetPrintHtml, PRINT_CSP } from '@/lib/sheet-print';
import type { DrivePerson } from './DocsDrive';

interface Props {
  doc: DriveDoc;
  initialState: Uint8Array | null;
  authToken?: string;
  user: { id: string; name: string };
  isMobile: boolean;
  onClose: () => void;
  onShare?: (doc: DriveDoc) => void;
  onToast: (msg: string) => void;
  onTitle?: (id: string, title: string) => void;
  people?: DrivePerson[];
  isAdmin?: boolean;
}
interface Peer { name: string; color: string; cell?: { tab: string; r: number; c: number } }
type SaveState = 'saved' | 'dirty' | 'saving' | 'error';
interface Sel { r: number; c: number; r2: number; c2: number }
type Edit = { r: number; c: number; text: string } | null;
interface ClipCell { raw: string; fmt: string; bold: boolean; valid: string }
interface Clip { text: string; r1: number; c1: number; cells: ClipCell[][] }

// Vertical alignment of a cell's text (an Excel import keeps its Top / Middle / Bottom). Middle is the default look; a wrapped cell otherwise starts at the top.
function vaStyle(f: CellFmt, wrap_: boolean, height: number, Z: number): React.CSSProperties {
  const va = f.va;
  if (!va) return {};
  const lh = Math.max(14, Math.round((f.fs ?? 13) * 1.3)) * Z;
  if (wrap_) return va === 't' ? {} : { display: 'flex', flexDirection: 'column', justifyContent: va === 'b' ? 'flex-end' : 'center' };
  if (va === 'm') return {};
  return { lineHeight: `${lh}px`, paddingTop: va === 't' ? 3 * Z : Math.max(0, height - lh - 3 * Z) };
}
// Text sizes are stored in px (13 = the default) but shown in POINTS like Excel / Docs: 10 pt is the default, 11 pt = 14.67 px.
const PT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36];
const ptOfPx = (px: number) => Math.round(px * 0.75 * 2) / 2;
const pxOfPt = (pt: number) => (pt === 10 ? null : Math.round(pt * 4 / 3 * 100) / 100);
const ROW_H = 26, HEAD_H = 26, DEF_W = 120, MIN_W = 36;
const ARROW_W = 19;
const LOCAL = 'sheet-local';
const LINK = /^(https?:\/\/\S+|[^\s@]+@[^\s@]+\.[^\s@]+)$/;

export default function SheetWorkspace({ doc, initialState, authToken, user, isMobile, onClose, onShare, onToast, onTitle, people = [], isAdmin = false }: Props) {
  const [handle, setHandle] = useState<CollabHandle | null>(null);
  const [status, setStatus] = useState<CollabStatus>('connecting');
  const [save, setSave] = useState<SaveState>('saved');
  const [title, setTitle] = useState(doc.title);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [panel, setPanel] = useState<null | 'activity' | 'comments'>(null);
  const [comments, setComments] = useState<DriveComment[]>([]);
  const commentsReload = useRef<() => Promise<void>>(async () => {});
  const [menuSlot, setMenuSlot] = useState<HTMLDivElement | null>(null);   // desktop: the grid draws its menus up in the title row
  const [cTarget, setCTarget] = useState<{ tabId: string; r: number; c: number } | null>(null);
  const [jump, setJump] = useState<{ tabId: string; r: number; c: number; n: number } | null>(null);
  const [history, setHistory] = useState(false);
  const me = useMemo<Peer>(() => ({ name: user.name || 'Teammate', color: colorFor(user.id) }), [user.id, user.name]);
  const authRef = useRef(authToken); authRef.current = authToken;
  const toastRef = useRef(onToast); toastRef.current = onToast;
  const flushRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const supabase = createClient();
    if (authToken) supabase.realtime.setAuth(authToken);
    const h = acquireDoc(supabase, doc.id, { onStatus: setStatus, initialState });
    h.awareness.setLocalStateField('user', me);
    const refreshPeers = () => {
      const list: Peer[] = [];
      h.awareness.getStates().forEach((s, clientId) => {
        if (clientId === h.ydoc.clientID) return;
        const st = s as { user?: Peer; cell?: Peer['cell'] };
        if (st.user?.name) list.push({ ...st.user, cell: st.cell });
      });
      setPeers(list);
    };
    h.awareness.on('change', refreshPeers); refreshPeers();

    const meta = h.ydoc.getMap<unknown>('meta');
    const loadComments = async () => {
      try {
        const r = await fetch(`/api/crm/drive/comments/${doc.id}`, { headers: authRef.current ? { Authorization: `Bearer ${authRef.current}` } : {} });
        if (r.ok) setComments(((await r.json()) as { comments: DriveComment[] }).comments ?? []);
      } catch { /* retried on the next poll */ }
    };
    void loadComments(); commentsReload.current = loadComments;
    const poll = setInterval(() => { if (document.visibilityState === 'visible') void loadComments(); }, 30_000);
    const onMeta = (ev: Y.YMapEvent<unknown>) => {
      if (!ev.transaction.local && ev.keysChanged.has('commentsRev')) void loadComments();   // a teammate commented, replied or resolved
      if (ev.transaction.local || !ev.keysChanged.has('title')) return;
      const t = meta.get('title');
      if (typeof t === 'string') { setTitle(t); onTitle?.(doc.id, t); }
    };
    meta.observe(onMeta);

    // Saving: collect updates, merge, send after typing pauses (or every 6 s while typing).
    const pending: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined, maxTimer: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
    let saving = false, again = false;
    const headers = () => ({ 'Content-Type': 'application/json', ...(authRef.current ? { Authorization: `Bearer ${authRef.current}` } : {}) });
    const flush = async (leaving = false) => {
      clearTimeout(timer); clearTimeout(maxTimer); timer = undefined; maxTimer = undefined;
      if (!pending.length) return;
      if (saving) { again = true; return; }
      const batch = pending.splice(0);
      const merged = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
      const b64 = toBase64(merged);
      saving = true; setSave('saving');
      try {
        const r = await fetch(`/api/crm/drive/doc-state/${doc.id}`, { method: 'PUT', headers: headers(), body: JSON.stringify({ update: b64 }), keepalive: leaving && b64.length < 60_000 });
        if (!r.ok) {
          if (r.status === 404 || r.status === 410) { setSave('error'); toastRef.current('This spreadsheet is no longer available — your last changes could not be saved'); return; }
          throw new Error(String(r.status));
        }
        if (!pending.length) setSave('saved');
      } catch {
        pending.unshift(merged); setSave('error');
        clearTimeout(retry); retry = setTimeout(() => void flush(), 5000);
      } finally {
        saving = false;
        if ((again || pending.length) && !retry) { again = false; timer = setTimeout(() => void flush(), 400); }
      }
    };
    flushRef.current = async () => {
      await flush();
      for (let i = 0; i < 30 && (saving || pending.length); i++) { await new Promise(r => setTimeout(r, 150)); if (!saving && pending.length) await flush(); }
      // Never carry on with a copy that is behind what is on screen (a PDF, a signature request or a version made from stale text is worse than a short wait).
      if (saving || pending.length) throw new Error('Your latest edits are still saving — give it a moment and try again.');
    };
    const onUpdate = (u: Uint8Array, origin: unknown) => {
      if (origin === 'seed') return;
      pending.push(u);
      setSave(s => (s === 'saving' ? s : 'dirty'));
      clearTimeout(timer); timer = setTimeout(() => void flush(), 1200);
      if (!maxTimer) maxTimer = setTimeout(() => void flush(), 6000);
    };
    h.ydoc.on('update', onUpdate);
    const onHide = () => { if (document.visibilityState === 'hidden') void flush(true); };
    const onPageHide = () => void flush(true);
    const onBeforeUnload = (e: BeforeUnloadEvent) => { if (pending.length || saving) { e.preventDefault(); e.returnValue = ''; } };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    setHandle(h);
    return () => {
      h.awareness.off('change', refreshPeers); meta.unobserve(onMeta); h.ydoc.off('update', onUpdate);
      document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', onPageHide); window.removeEventListener('beforeunload', onBeforeUnload);
      clearInterval(poll); clearTimeout(retry); void flush(true); releaseDoc(doc.id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);

  const titleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingTitle = useRef<string | null>(null);   // typed but not yet confirmed saved
  // Save the title now. Reports a failure (it used to be swallowed, so a rename could look done and silently not stick) and keeps it
  // pending so the next blur / keystroke / close tries again. `keepalive` lets it finish even while the tab is closing.
  const saveTitle = async (closing = false) => {
    clearTimeout(titleTimer.current);
    const t = (pendingTitle.current ?? '').trim();
    if (pendingTitle.current === null || !t) { pendingTitle.current = null; return; }
    onTitle?.(doc.id, t);
    try {
      const r = await fetch(`/api/crm/drive/items/doc/${doc.id}`, { method: 'PATCH', keepalive: closing, headers: { 'Content-Type': 'application/json', ...(authRef.current ? { Authorization: `Bearer ${authRef.current}` } : {}) }, body: JSON.stringify({ title: t }) });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || 'The new name was not saved');
      if (pendingTitle.current !== null && pendingTitle.current.trim() === t) pendingTitle.current = null;
    } catch (e) { if (!closing) onToast((e as Error).message || 'The new name was not saved — check your connection and try again'); }
  };
  const saveTitleRef = useRef(saveTitle); saveTitleRef.current = saveTitle;
  useEffect(() => {
    const out = () => { if (pendingTitle.current !== null) void saveTitleRef.current(true); };
    window.addEventListener('pagehide', out);
    return () => { window.removeEventListener('pagehide', out); out(); };   // closing the document also saves a name typed in the last moment
  }, []);
  const onTitleInput = (v: string) => {
    setTitle(v);
    handle?.ydoc.getMap<string>('meta').set('title', v);
    pendingTitle.current = v;
    clearTimeout(titleTimer.current);
    titleTimer.current = setTimeout(() => void saveTitleRef.current(), 700);
  };

  // open comment threads per cell ("tabId|r:c" -> count), for the corner markers
  const cellComments = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of comments) { if (c.parent_id || c.resolved_at) continue; const a = parseCellAnchor(c.anchor_text); if (a) m.set(`${a.tabId}|${a.r}:${a.c}`, (m.get(`${a.tabId}|${a.r}:${a.c}`) ?? 0) + 1); }
    return m;
  }, [comments]);
  const openCellComments = useMemo(() => comments.filter(c => !c.parent_id && !c.resolved_at && parseCellAnchor(c.anchor_text)).length, [comments]);
  const tabNameOf = (id: string) => (handle ? listTabs(handle.ydoc).find(t => t.id === id)?.name ?? null : null);
  // Rows / columns inserted or deleted: cell comments move with their cells (calls go one at a time so deleting several rows stays in order).
  const shiftQueue = useRef<Promise<unknown>>(Promise.resolve());
  const shiftComments = (tabId: string, axis: 'row' | 'col', at: number, delta: 1 | -1) => {
    if (!comments.some(c => !c.parent_id && parseCellAnchor(c.anchor_text)?.tabId === tabId)) return;
    shiftQueue.current = shiftQueue.current.then(async () => {
      try {
        await fetch(`/api/crm/drive/comments/${doc.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(authRef.current ? { Authorization: `Bearer ${authRef.current}` } : {}) }, body: JSON.stringify({ tabId, axis, at, delta }) });
        await commentsReload.current(); handle?.ydoc.getMap<unknown>('meta').set('commentsRev', Date.now());
      } catch { /* the anchors stay where they were */ }
    });
  };
  const swapComments = (tabId: string, axis: 'row' | 'col', a: number, b: number) => {
    if (!comments.some(c => !c.parent_id && parseCellAnchor(c.anchor_text)?.tabId === tabId)) return;
    shiftQueue.current = shiftQueue.current.then(async () => {
      try {
        await fetch(`/api/crm/drive/comments/${doc.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(authRef.current ? { Authorization: `Bearer ${authRef.current}` } : {}) }, body: JSON.stringify({ tabId, axis, swap: [a, b] }) });
        await commentsReload.current(); handle?.ydoc.getMap<unknown>('meta').set('commentsRev', Date.now());
      } catch { /* the anchors stay where they were */ }
    });
  };
  const commentAt = (t: { tabId: string; r: number; c: number }, follow?: boolean) => { setCTarget(t); if (!follow) { setPanel('comments'); void commentsReload.current(); } };
  const dot = status === 'connected' ? '#16a34a' : status === 'connecting' ? '#d97706' : '#dc2626';
  const statusLabel = status === 'connected' ? 'Live' : status === 'connecting' ? 'Connecting…' : status === 'denied' ? 'No live access' : 'Reconnecting…';
  const saveLabel = save === 'saved' ? 'Saved' : save === 'saving' ? 'Saving…' : save === 'dirty' ? 'Unsaved changes' : 'Couldn’t save — retrying';

  return (
    <Frame isMobile={isMobile}>
      {/* On a computer the title and the menus share one row, so the sheet gets the height. Narrower than 1360px the menus drop under the title. */}
      <style>{`@media (max-width:1359px){.sx-menuslot{order:1;flex-basis:100%!important}.sx-titlebox{flex:1 1 0!important}.sx-title{width:var(--tch)!important}}`}</style>
      <header style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', rowGap: isMobile ? 4 : 0, columnGap: isMobile ? 4 : 8, padding: isMobile ? '8px 10px' : '3px 10px', background: 'var(--k-fff)', borderBottom: '1px solid var(--k-e5e7eb)', flexShrink: 0 }}>
        <button type="button" onClick={onClose} aria-label="Back to Docs" style={{ ...iconBtn(isMobile), fontSize: 18 }}>←</button>
        <div className={isMobile ? undefined : 'sx-titlebox'} style={{ flex: isMobile ? '1 1 calc(100% - 56px)' : '0 1 auto', minWidth: 0, display: isMobile ? 'block' : 'flex', alignItems: 'center', gap: 4 }}>
          <input value={title} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }} onChange={e => onTitleInput(e.target.value)} aria-label="Spreadsheet title" maxLength={300} title={title} className={isMobile ? undefined : 'sx-title'}
            style={{ ['--tch' as string]: `${Math.min(90, Math.max(14, title.length + 2))}ch`, width: isMobile ? '100%' : 'min(var(--tch), 24vw)', minWidth: 0, minHeight: isMobile ? undefined : 30, height: isMobile ? undefined : 30, border: '1px solid transparent', borderRadius: 6, background: 'transparent', fontSize: isMobile ? 16 : 15, fontWeight: 600, color: 'var(--k-1a1a1a)', padding: '3px 6px', fontFamily: "'DM Sans',sans-serif", textOverflow: 'ellipsis' }}
            onFocus={e => (e.currentTarget.style.borderColor = 'var(--k-d1d5db)')} onBlur={e => { e.currentTarget.style.borderColor = 'transparent'; void saveTitle(); }} />
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 11.5, color: 'var(--k-9ca3af)', padding: '0 6px', flexWrap: isMobile ? 'wrap' : 'nowrap', whiteSpace: 'nowrap', flexShrink: 0 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: dot }} />{statusLabel}</span>
            <span style={{ color: save === 'error' ? 'var(--k-dc2626)' : undefined }}>{saveLabel}</span>
            {doc.visibility === 'private' && <span>🔒 Private</span>}
          </div>
        </div>
        {!isMobile && <div ref={setMenuSlot} className="sx-menuslot" style={{ flex: '1 1 600px', minWidth: 0 }} />}
        <div style={{ display: isMobile ? 'contents' : 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
          {[me, ...peers].slice(0, 5).map((p, i) => (
            <span key={i} title={i === 0 ? `${p.name} (you)` : p.name}
              style={{ width: 28, height: 28, borderRadius: '50%', background: p.color, color: '#fff', fontSize: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginLeft: i ? -7 : 0, border: '2px solid var(--k-fff)' }}>
              {p.name.slice(0, 1).toUpperCase()}
            </span>
          ))}
          {peers.length > 4 && <span style={{ fontSize: 11, marginLeft: 4, color: 'var(--k-6b7280)' }}>+{peers.length - 4}</span>}
        </div>
        <button type="button" onClick={() => setPanel(p => (p === 'comments' ? null : 'comments'))} aria-pressed={panel === 'comments'} aria-label="Comments" title="Comments"
          style={{ ...btnStyle(isMobile), padding: isMobile ? '0 8px' : '0 10px', background: panel === 'comments' ? 'var(--k-fdf6e9)' : 'var(--k-fff)' }}>💬{openCellComments > 0 && <span style={{ marginLeft: 4, fontSize: 12, color: 'var(--k-a06a12)' }}>{openCellComments}</span>}</button>
        <button type="button" onClick={() => setPanel(p => (p === 'activity' ? null : 'activity'))} aria-pressed={panel === 'activity'} aria-label="Activity log" title="Activity — every change to this spreadsheet"
          style={{ ...btnStyle(isMobile), padding: isMobile ? '0 8px' : '0 10px', background: panel === 'activity' ? 'var(--k-fdf6e9)' : 'var(--k-fff)' }}>📜</button>
        <button type="button" onClick={() => setHistory(true)} aria-label="Version history" title="Version history" style={{ ...btnStyle(isMobile), padding: isMobile ? '0 8px' : '0 10px' }}>🕘</button>
        {onShare && <button type="button" onClick={() => onShare({ ...doc, title })} style={{ ...btnStyle(isMobile), background: '#c9922c', color: '#fff', border: 'none' }}>Share</button>}
        </div>
      </header>
      {status === 'denied' && (
        <div style={{ background: 'var(--k-fffbeb)', color: 'var(--k-92400e)', padding: '8px 16px', fontSize: 13, borderBottom: '1px solid var(--k-fde68a)' }}>
          Live editing isn’t available for you on this spreadsheet. What you type is saved, but others won’t see it until they reload.
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {handle ? <Grid handle={handle} me={me} userId={user.id} isAdmin={isAdmin} onHistory={() => setHistory(true)} peers={peers} isMobile={isMobile} docId={doc.id} isPrivate={doc.visibility === 'private'} authToken={authToken} title={title} onToast={onToast} cellComments={cellComments} onCommentAt={commentAt} commentsOpen={panel === 'comments'} jump={jump} onShiftComments={shiftComments} onSwapComments={swapComments} menuSlot={menuSlot} />
          : <div style={{ padding: 28, color: 'var(--k-9ca3af)' }}>Connecting…</div>}
        {panel === 'comments' && handle && (
          <CellCommentsPanel docId={doc.id} authToken={authToken} me={user} people={people} isMobile={isMobile} isAdmin={isAdmin} onToast={onToast} onClose={() => setPanel(null)}
            comments={comments} reload={() => commentsReload.current()} bump={() => handle.ydoc.getMap<unknown>('meta').set('commentsRev', Date.now())}
            target={cTarget && tabNameOf(cTarget.tabId) ? { ...cTarget, tabName: tabNameOf(cTarget.tabId)!, label: addr(cTarget.r, cTarget.c) } : null}
            labelOf={a => addr(a.r, a.c)} tabName={tabNameOf} goTo={a => setJump(j => ({ ...a, n: (j?.n ?? 0) + 1 }))} />
        )}
        {panel === 'activity' && <ActivityPanel docId={doc.id} authToken={authToken} me={user} people={people} isMobile={isMobile} onToast={onToast} onClose={() => setPanel(null)} />}
      </div>
      {history && handle && <HistoryDialog docId={doc.id} authToken={authToken} ydoc={handle.ydoc} people={people} flush={() => flushRef.current()} onToast={onToast} onClose={() => setHistory(false)} />}
    </Frame>
  );
}

function SparkSvg({ kind, nums, w, h }: { kind: string; nums: number[]; w: number; h: number }) {
  if (nums.length < 1) return null;
  const lo = Math.min(0, ...nums), hi = Math.max(...nums), span = hi - lo || 1, n = nums.length;
  const y = (v: number) => h - 2 - ((v - lo) / span) * (h - 4);
  if (kind === 'bar') { const bw = Math.max(1.5, w / n - 1.5); return <svg width={w} height={h} style={{ display: 'block' }}>{nums.map((v, i) => <rect key={i} x={i * (w / n)} y={Math.min(y(v), y(0))} width={bw} height={Math.max(1, Math.abs(y(v) - y(0)))} fill="#c9922c" />)}</svg>; }
  const pts = nums.map((v, i) => `${n === 1 ? w / 2 : (i * (w - 4)) / (n - 1) + 2},${y(v)}`).join(' ');
  return <svg width={w} height={h} style={{ display: 'block' }}><polyline points={pts} fill="none" stroke="#c9922c" strokeWidth={1.6} />{n > 0 && <circle cx={n === 1 ? w / 2 : w - 2} cy={y(nums[n - 1])} r={2.2} fill="#c9922c" />}</svg>;
}

function ImportDialog({ onInsert, onClose }: { onInsert: (name: string, range: string) => void; onClose: () => void }) {
  const [name, setName] = useState(''); const [rg, setRg] = useState('Sheet1!A1:D20');
  const f = { height: 34, border: '1px solid var(--k-d1d5db)', borderRadius: 8, padding: '0 10px', fontSize: 13.5, width: '100%', boxSizing: 'border-box' as const, background: 'var(--k-fff)', color: 'var(--k-1a1a1a)' };
  const l = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--k-6b7280)', margin: '10px 0 4px' };
  return (
    <Modal title="Import from another spreadsheet" onClose={onClose}>
      <div style={{ fontSize: 13, color: 'var(--k-6b7280)', lineHeight: 1.5 }}>Puts a live copy of another My Drive spreadsheet’s cells here, starting at the selected cell. It refreshes every couple of minutes and only works for sheets you can open.</div>
      <label style={l}>Spreadsheet name (exactly as it is called) or its link</label><input value={name} onChange={e => setName(e.target.value)} style={f} placeholder="Elkhorn Point call tracker" />
      <label style={l}>Range to bring in</label><input value={rg} onChange={e => setRg(e.target.value)} style={f} placeholder="Emailed Tenants!A1:H200" />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
        <button type="button" onClick={onClose} style={{ height: 34, padding: '0 14px', border: '1px solid var(--k-d1d5db)', borderRadius: 8, background: 'var(--k-fff)', cursor: 'pointer', fontWeight: 600, fontSize: 13.5 }}>Cancel</button>
        <button type="button" disabled={!name.trim() || !rg.trim()} onClick={() => { onInsert(name.trim(), rg.trim()); onClose(); }} style={{ height: 34, padding: '0 16px', border: 'none', borderRadius: 8, background: '#c9922c', color: '#fff', fontWeight: 700, fontSize: 13.5, cursor: 'pointer' }}>Import</button>
      </div>
    </Modal>
  );
}

// ── the grid ─────────────────────────────────────────────────────────────────────────────

const rangeLabel = (a: { r1: number; c1: number; r2: number; c2: number }) => (a.r1 === a.r2 && a.c1 === a.c2 ? addr(a.r1, a.c1) : `${addr(a.r1, a.c1)}:${addr(a.r2, a.c2)}`);
function parseRange(t: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const m = /^\s*\$?([A-Za-z]{1,3})\$?(\d{1,5})(?:\s*:\s*\$?([A-Za-z]{1,3})\$?(\d{1,5}))?\s*$/.exec(t); if (!m) return null;
  const c1 = colIndex(m[1]), r1 = Number(m[2]) - 1, c2 = m[3] ? colIndex(m[3]) : c1, r2 = m[4] ? Number(m[4]) - 1 : r1;
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}
const moveKeys = (m: Y.Map<unknown>, axis: 'row' | 'col', at: number, delta: 1 | -1) => {
  const moves: Array<[string, string | null, unknown]> = [];
  m.forEach((v, k) => {
    const [r, c] = parseKey(k); const i = axis === 'row' ? r : c;
    if (delta === 1 && i >= at) moves.push([k, axis === 'row' ? cellKey(r + 1, c) : cellKey(r, c + 1), v]);
    if (delta === -1) { if (i === at) moves.push([k, null, v]); else if (i > at) moves.push([k, axis === 'row' ? cellKey(r - 1, c) : cellKey(r, c - 1), v]); }
  });
  for (const [k] of moves) m.delete(k);
  for (const [, to, v] of moves) if (to) m.set(to, v);
};

function Grid({ handle, me, userId, isAdmin, peers, isMobile, docId, isPrivate, authToken, title, onToast, onHistory, cellComments, onCommentAt, commentsOpen, jump, onShiftComments, onSwapComments, menuSlot }: { menuSlot: HTMLDivElement | null; handle: CollabHandle; me: Peer; userId: string; isAdmin: boolean; onHistory: () => void; peers: Peer[]; isMobile: boolean; docId: string; isPrivate?: boolean; authToken?: string; title: string; onToast: (m: string) => void; cellComments: Map<string, number>; onCommentAt: (t: { tabId: string; r: number; c: number }, follow?: boolean) => void; commentsOpen: boolean; jump: { tabId: string; r: number; c: number; n: number } | null; onShiftComments: (tabId: string, axis: 'row' | 'col', at: number, delta: 1 | -1) => void; onSwapComments: (tabId: string, axis: 'row' | 'col', a: number, b: number) => void }) {
  const ydoc = handle.ydoc;
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const Z = zoom;
  const [extData, setExtData] = useState<Map<string, Val[][]>>(new Map());
  const [pivotDlg, setPivotDlg] = useState<null | { edit?: string }>(null);
  const [importDlg, setImportDlg] = useState(false);
  const [crmRows, setCrmRows] = useState<number[] | null>(null);
  const [sel, setSel] = useState<Sel>({ r: 0, c: 0, r2: 0, c2: 0 });
  const [edit, setEditState] = useState<Edit>(null);
  const editRef = useRef<Edit>(null);   // always current, so keys typed before React re-renders are not lost
  const setEdit = (v: Edit) => { editRef.current = v; setEditState(v); };
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [box, setBox] = useState({ w: 800, h: 500 });
  const [bar, setBar] = useState<string | null>(null);       // formula bar text while it is focused
  const barSkipBlur = useRef(false);                           // Enter / Esc already settled the bar; the blur they cause must not commit it again
  const [nameBox, setNameBox] = useState<string | null>(null); // the cell-name box text while it is being typed in
  const [tabMenu, setTabMenu] = useState<{ id: string; left: number; bottom: number } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Team-notes columns on a live CRM tab are also saved on each contact's card. Say so once per sheet (the person can dismiss it for good).
  const noteKey = `crm:sheet-notes-hint:${docId}`;
  const [noteHintOff, setNoteHintOff] = useState(true);   // starts hidden so a server render / blocked storage shows nothing
  useEffect(() => { try { setNoteHintOff(localStorage.getItem(noteKey) === '1'); } catch { setNoteHintOff(false); } }, [noteKey]);
  const [filtersOn, setFiltersOn] = useState(false);
  const [filters, setFilters] = useState<Record<number, string[]>>({});     // column -> hidden values (this person only)
  const [filterMenu, setFilterMenu] = useState<{ c: number; q: string } | null>(null);
  const [find, setFind] = useState<{ q: string; rep: string; idx: number; replace: boolean } | null>(null);
  const [palette, setPalette] = useState(false);
  const [helpDlg, setHelpDlg] = useState<null | 'keys' | 'funcs'>(null);
  const [caret, setCaret] = useState(0);
  const [acIdx, setAcIdx] = useState(-1);
  const [acOff, setAcOff] = useState(false);
  const barRef = useRef<HTMLInputElement>(null);
  const refSpan = useRef<{ start: number; end: number; first: string } | null>(null);
  const [condFilters, setCondFilters] = useState<Record<number, { op: string; val: string }>>({});
  const [cleanDlg, setCleanDlg] = useState<null | 'dedupe' | 'split'>(null);
  const [rowDrag, setRowDrag] = useState<{ from: number; to: number } | null>(null);
  const [hoverCol, setHoverCol] = useState<number | null>(null);
  const [hoverRow, setHoverRow] = useState<number | null>(null);
  const [canHover] = useState(() => typeof window !== 'undefined' && window.matchMedia('(hover: hover)').matches);   // not on touch screens: a tap must never move a row
  const NUM_W = canHover ? 64 : 48;   // the row-number column: wider only where the move arrows can appear beside the number
  const [colDrag, setColDrag] = useState<{ from: number; to: number } | null>(null);
  const suppressClick = useRef(false);
  const [ctx, setCtx] = useState<{ x: number; y: number; r: number; c: number; head?: 'col' | 'row' } | null>(null);
  const [dlg, setDlg] = useState<null | 'cond' | 'valid' | 'note' | 'chart' | 'protect'>(null);
  const [chartEdit, setChartEdit] = useState<ChartDef | null>(null);
  const [painter, setPainter] = useState<{ fmt: string; bold: boolean } | null>(null);
  const painterRef = useRef<typeof painter>(null); painterRef.current = painter;
  const [dd, setDd] = useState<{ r: number; c: number } | null>(null);
  const [fill, setFill] = useState<{ r: number; c: number } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);
  const clip = useRef<Clip | null>(null);
  const fmtCache = useRef(new Map<string, CellFmt>());
  const undo = useMemo(() => new Y.UndoManager([tabsMap(ydoc), fmtMap(ydoc), validMap(ydoc), notesMap(ydoc), condList(ydoc), extMap(ydoc), mergeList(ydoc), chartList(ydoc), lockList(ydoc)], { trackedOrigins: new Set([LOCAL]), captureTimeout: 400 }), [ydoc]);
  useEffect(() => () => undo.destroy(), [undo]);

  // Re-render whenever anything in the sheet changes (mine or a teammate's).
  useEffect(() => {
    const on = () => bump();
    const shared = [tabsMap(ydoc), fmtMap(ydoc), validMap(ydoc), notesMap(ydoc), condList(ydoc), extMap(ydoc), mergeList(ydoc), chartList(ydoc), lockList(ydoc)] as Array<Y.AbstractType<unknown>>;
    shared.forEach(t => t.observeDeep(on));
    return () => shared.forEach(t => t.unobserveDeep(on));
  }, [ydoc]);

  const tabs = useMemo(() => listTabs(ydoc), [ydoc, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const tab: TabInfo | undefined = tabs.find(t => t.id === activeId) ?? tabs[0];
  const tabId = tab?.id ?? '';
  // ── what each cell holds: typed text, imported data (IMPORTRANGE spills into the cells next to it), or a pivot table's computed grid ──
  const parsePivot = (x: unknown): PivotDef | null => { try { return typeof x === 'string' ? (JSON.parse(x) as PivotDef) : null; } catch { return null; } };
  const byName = useMemo(() => new Map(tabs.map(t => [t.name, t.map])), [tabs]);
  const baseEval = useMemo(() => new Evaluator((tn, r, c) => (byName.get(tn ?? '')?.get('cells') as Y.Map<string> | undefined)?.get(cellKey(r, c)) ?? '', tab?.name ?? '', extData), [byName, tab?.name, version, extData]); // eslint-disable-line react-hooks/exhaustive-deps
  const pivotGrids = useMemo(() => {
    const m = new Map<string, string[][]>();
    for (const t of tabs) { const d = parsePivot(t.map.get('pivot')); if (d && byName.has(d.src)) m.set(t.name, buildPivot(d, (r, c) => baseEval.value(d.src, r, c))); }
    return m;
  }, [tabs, byName, baseEval]); // eslint-disable-line react-hooks/exhaustive-deps
  const spill = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of tabs) tCells(t.map).forEach((v, k) => {
      const mt = IMPORT_RE.exec(v); if (!mt) return; const mat = extData.get(`${mt[1]}|${mt[2]}`); if (!mat) return;
      const [r, c] = parseKey(k);
      mat.forEach((row, i) => row.forEach((x, j) => { if ((i || j) && (tCells(t.map).get(cellKey(r + i, c + j)) ?? '') === '') m.set(`${t.name}!${r + i}:${c + j}`, x instanceof SheetError ? x.code : x === null ? '' : String(x)); }));
    });
    return m;
  }, [tabs, extData, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const getter = useCallback((tn: string | null, r: number, c: number) => {
    const g = pivotGrids.get(tn ?? ''); if (g) return g[r]?.[c] ?? '';
    const own = (byName.get(tn ?? '')?.get('cells') as Y.Map<string> | undefined)?.get(cellKey(r, c)) ?? '';
    return own !== '' ? own : spill.get(`${tn}!${r}:${c}`) ?? '';
  }, [pivotGrids, byName, spill]);
  const evaluator = useMemo(() => new Evaluator(getter, tab?.name ?? '', extData), [getter, tab?.name, extData]);
  const pivotGrid = tab ? pivotGrids.get(tab.name) : undefined;
  const isPivot = !!pivotGrid;
  const raw = useCallback((r: number, c: number) => (tab ? getter(tab.name, r, c) : ''), [tab, getter]);

  const rows = pivotGrid ? Math.min(MAX_ROWS, Math.max(40, pivotGrid.length + 20)) : Math.min(MAX_ROWS, Number(tab?.map.get('rows') ?? 100));
  const ncols = pivotGrid ? Math.min(MAX_COLS, Math.max(12, (pivotGrid[0]?.length ?? 0) + 3)) : Math.min(MAX_COLS, Number(tab?.map.get('ncols') ?? 12));
  const frozen = Math.min(rows, Number(tab?.map.get('frozen') ?? 0));
  const fc = Math.min(ncols - 1, Number(tab?.map.get('frozenCols') ?? 0));
  const widths = useMemo(() => {
    const w: number[] = [];
    for (let c = 0; c < ncols; c++) w.push(extMap(ydoc).get(`${tabId}|hc|${c}`) ? 0 : Math.round(Math.max(MIN_W, Number(tab ? tCols(tab.map).get(String(c)) : 0) || DEF_W) * Z));
    return w;
  }, [tab, ncols, version, Z]); // eslint-disable-line react-hooks/exhaustive-deps
  const lefts = useMemo(() => { const l = [0]; widths.forEach((w, i) => l.push(l[i] + w)); return l; }, [widths]);
  const totalW = lefts[lefts.length - 1];
  const fcW = lefts[fc];

  const fmtOf = (r: number, c: number): CellFmt => {
    const s = fmtMap(ydoc).get(mkey(tabId, r, c)); if (!s) return {};
    let f = fmtCache.current.get(s); if (!f) { try { f = JSON.parse(s) as CellFmt; } catch { f = {}; } fmtCache.current.set(s, f); }
    return f;
  };
  const rules = useMemo(() => condList(ydoc).toArray().map(s => { try { return JSON.parse(s) as CondRule; } catch { return null; } }).filter((x): x is CondRule => !!x && x.tab === tabId), [ydoc, tabId, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = (r: number, c: number) => { const f = fmtOf(r, c); const t = formatVal(evaluator.value(null, r, c), f); return f.rt ? stripRich(t) : t; };

  // ── which rows are visible (hidden rows and filters), and how tall each one is (display index ↔ sheet row) ──
  const hdrRows = Math.max(frozen, 1);
  const filterKey = JSON.stringify(filters) + JSON.stringify(condFilters);
  const order = useMemo(() => {
    const hiddenSet = new Set<number>();
    extMap(ydoc).forEach((_v, k) => { if (k.startsWith(tabId + '|hr|')) hiddenSet.add(Number(k.slice(tabId.length + 4))); });
    const hidden = filtersOn ? Object.entries(filters).map(([c, v]) => [Number(c), new Set(v)] as [number, Set<string>]) : [];
    const conds = filtersOn ? Object.entries(condFilters).map(([c, f]) => [Number(c), f] as [number, { op: string; val: string }]) : [];
    const out: number[] = [];
    for (let r = 0; r < rows; r++) {
      if (hiddenSet.has(r)) continue;
      if (r >= hdrRows) {
        if (hidden.length && !hidden.every(([c, set]) => !set.has(formatVal(evaluator.value(null, r, c), fmtOf(r, c))))) continue;
        if (conds.length && !conds.every(([c, f]) => { const v = evaluator.value(null, r, c); return f.op === 'notcontains' ? !condMatch(v, 'contains', f.val) : condMatch(v, f.op as CondOp, f.val); })) continue;
      }
      out.push(r);
    }
    return out.length ? out : [0];
  }, [filtersOn, filterKey, rows, evaluator, tabId, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const posOf = useMemo(() => { const m = new Map<number, number>(); order.forEach((r, i) => m.set(r, i)); return m; }, [order]);
  const nRows = order.length;
  const rowAt = (i: number) => order[Math.max(0, Math.min(nRows - 1, i))];
  const idxOf = (r: number) => posOf.get(r) ?? -1;
  // wrapped text makes a row taller (an estimate from the text length and the column width); a person can also drag a row's height
  const wrapH = useMemo(() => {
    const m = new Map<number, number>();
    fmtMap(ydoc).forEach((sv, k) => {
      if (!k.startsWith(tabId + '|') || !(sv.includes('"wr"') || sv.includes('"fs"'))) return;
      const [r, c] = parseKey(k.slice(tabId.length + 1)); const f = fmtOf(r, c); const fs = f.fs ?? 13; const lh = Math.max(17, Math.round(fs * 1.3));
      let h = fs > 13 ? Math.round(fs * 1.5 + 8) : 0;
      const w = Math.max(30, (widths[c] ?? DEF_W) / Z - 14);
      if (f.wr && widths[c]) {
        const txt = formatVal(evaluator.value(null, r, c), f);
        const lines = txt.split('\n').reduce((a, part) => a + Math.max(1, Math.ceil((part.length * 7.1 * fs / 13) / w)), 0);
        h = Math.max(h, lines * lh + 9);
      }
      if (h) m.set(r, Math.max(m.get(r) ?? 0, h * Z));
    });
    return m;
  }, [ydoc, tabId, widths, evaluator, version, Z]); // eslint-disable-line react-hooks/exhaustive-deps
  const heights = useMemo(() => order.map(r => Math.round(Math.max((Number(extMap(ydoc).get(`${tabId}|rh|${r}`)) || ROW_H) * Z, wrapH.get(r) ?? 0))), [order, wrapH, ydoc, tabId, version, Z]); // eslint-disable-line react-hooks/exhaustive-deps
  const tops = useMemo(() => { const t = [0]; heights.forEach((h, i) => t.push(t[i] + h)); return t; }, [heights]);
  const idxAtY = (y: number) => { let lo = 0, hi = nRows - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops[mid] <= y) lo = mid; else hi = mid - 1; } return lo; };
  const frozenH = tops[Math.min(frozen, nRows)];
  const bandOn = !!extMap(ydoc).get(`${tabId}|band`);
  const merges = useMemo(() => mergeList(ydoc).toArray().map(x => { try { return JSON.parse(x) as MergeRange; } catch { return null; } }).filter((x): x is MergeRange => !!x && x.tab === tabId), [ydoc, tabId, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const mergeOf = useMemo(() => { const m = new Map<string, { a: MergeRange; anchor: boolean }>(); for (const a of merges) for (let r = a.r1; r <= a.r2; r++) for (let c = a.c1; c <= a.c2; c++) m.set(cellKey(r, c), { a, anchor: r === a.r1 && c === a.c1 }); return m; }, [merges]);
  const charts = useMemo(() => chartList(ydoc).toArray().map(x => { try { return JSON.parse(x) as ChartDef; } catch { return null; } }).filter((x): x is ChartDef => !!x && x.tab === tabId), [ydoc, tabId, version]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = body.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el); setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [tabId]);
  useEffect(() => { const el = body.current; if (el) { el.scrollTop = 0; el.scrollLeft = 0; } setScroll({ top: 0, left: 0 }); setFilters({}); setCondFilters({}); setFilterMenu(null); setDd(null); }, [tabId]);
  useEffect(() => { handle.awareness.setLocalStateField('cell', { tab: tabId, r: sel.r, c: sel.c }); }, [handle, tabId, sel.r, sel.c]);

  // ── edits (every change is one transaction tagged LOCAL so Undo only undoes my own) ──
  // protected ranges: only the person who set one (and admins) may change its cells. This is checked in the editor — it guards against
  // accidents, not against someone deliberately bypassing the page.
  const locks = useMemo(() => lockList(ydoc).toArray().map(x => { try { return JSON.parse(x) as LockRange; } catch { return null; } }).filter((x): x is LockRange => !!x && x.tab === tabId), [ydoc, tabId, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const lockAt = (r: number, c: number) => locks.find(l => r >= l.r1 && r <= l.r2 && c >= l.c1 && c <= l.c2);
  const canEditCell = (r: number, c: number) => { if (isPivot) return false; const l = lockAt(r, c); return !l || l.by === userId || isAdmin; };
  const denyMsg = (r: number, c: number) => (isPivot ? 'Pivot tables are read-only — change them with Data → Pivot table…' : `That range is protected by ${lockAt(r, c)?.byName ?? 'someone'}`);
  const choicesOf = (rule: ValidRule): string[] | undefined => {
    if (!rule.src) return rule.o;
    const m = /^\s*(?:'?([^'!]+)'?!)?([A-Za-z]{1,3})(\d{1,5})(?::([A-Za-z]{1,3})(\d{1,5}))?\s*$/.exec(rule.src); if (!m) return [];
    const tn = m[1] ?? tab?.name ?? ''; const c1 = colIndex(m[2]), r1 = Number(m[3]) - 1, c2 = m[4] ? colIndex(m[4]) : c1, r2 = m[5] ? Number(m[5]) - 1 : r1; const out: string[] = [];
    for (let r = Math.min(r1, r2); r <= Math.min(Math.max(r1, r2), Math.min(r1, r2) + 300); r++) for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) { const t = formatVal(evaluator.value(tn, r, c), {}); if (t) out.push(t); }
    return out;
  };
  const tx = useCallback((fn: () => void) => { ydoc.transact(fn, LOCAL); }, [ydoc]);
  const setCell = (r: number, c: number, text: string, opts?: { silent?: boolean }) => {
    if (!tab) return;
    if (!canEditCell(r, c)) { if (!opts?.silent) onToast(denyMsg(r, c)); return; }
    const rule = getValid(ydoc, tabId, r, c);
    if (rule && rule.t !== 'check') { const msg = checkValid(rule, text, choicesOf(rule)); if (msg) { if (rule.warn) onToast(`⚠ ${msg}`); else { onToast(msg); return; } } }
    tx(() => {
      const cells = tCells(tab.map), k = cellKey(r, c);
      if (text === '') cells.delete(k); else cells.set(k, text);
      if (r >= Number(tab.map.get('rows') ?? 100) - 1) tab.map.set('rows', Math.min(MAX_ROWS, r + 21));
      if (c >= Number(tab.map.get('ncols') ?? 12) - 1) tab.map.set('ncols', Math.min(MAX_COLS, c + 3));
    });
  };

  const range = (s: Sel) => ({ r1: Math.min(s.r, s.r2), r2: Math.max(s.r, s.r2), c1: Math.min(s.c, s.c2), c2: Math.max(s.c, s.c2) });
  const R = range(sel);
  const forEachSel = (fn: (r: number, c: number) => void) => { for (let r = R.r1; r <= Math.min(R.r2, rows - 1); r++) for (let c = R.c1; c <= R.c2; c++) fn(r, c); };

  const clearRange = () => { if (!tab) return; if (isPivot) { onToast(denyMsg(0, 0)); return; } let blocked = false; tx(() => forEachSel((r, c) => { if (canEditCell(r, c)) tCells(tab.map).delete(cellKey(r, c)); else blocked = true; })); if (blocked) onToast('Some cells are protected and were left as they are'); };
  const toggleBold = () => { if (wrapEditSel('**', '**')) return; if (!tab) return; const b = tBold(tab.map); const on = !b.get(cellKey(R.r1, R.c1)); tx(() => forEachSel((r, c) => { if (on) b.set(cellKey(r, c), true); else b.delete(cellKey(r, c)); })); };
  const applyFmt = (patch: { [K in keyof CellFmt]?: CellFmt[K] | null }) => { tx(() => forEachSel((r, c) => patchFmt(ydoc, tabId, r, c, patch))); };
  const toggleFmt = (k: 'i' | 'u' | 's') => { if (wrapEditSel(k === 'i' ? '*' : k === 'u' ? '__' : '~~', k === 'i' ? '*' : k === 'u' ? '__' : '~~')) return; const on = !fmtOf(R.r1, R.c1)[k]; applyFmt({ [k]: on ? 1 : null }); };
  const selRef = useRef(sel); selRef.current = sel;
  // while a cell is being edited with some words selected, B / I / U / S and the colours apply to just those words
  const editSel = () => { const el = editor.current; const e = editRef.current; return el && e && el.selectionStart !== null && el.selectionEnd !== null && el.selectionStart !== el.selectionEnd ? { el, e, a: el.selectionStart, b: el.selectionEnd } : null; };
  const wrapEditSel = (open: string, close: string) => {
    const x = editSel(); if (!x) return false;
    const t = x.e.text; setEdit({ ...x.e, text: t.slice(0, x.a) + open + t.slice(x.a, x.b) + close + t.slice(x.b) });
    setTimeout(() => { const el = editor.current; if (el) { el.focus(); el.setSelectionRange(x.a + open.length, x.b + open.length); } }, 0);
    return true;
  };
  const toggleWrap = () => applyFmt({ wr: fmtOf(R.r1, R.c1).wr ? null : 1 });
  const setBorders = (mode: 'all' | 'outer' | 'top' | 'bottom' | 'left' | 'right' | 'none') => {
    tx(() => forEachSel((r, c) => {
      const b = new Set((fmtOf(r, c).bd ?? '').split('').filter(Boolean));
      const edge: Record<string, boolean> = { t: r === R.r1, b: r === R.r2, l: c === R.c1, r: c === R.c2 };
      if (mode === 'none') b.clear();
      else if (mode === 'all') ['t', 'b', 'l', 'r'].forEach(x => b.add(x));
      else if (mode === 'outer') Object.entries(edge).forEach(([k, v]) => { if (v) b.add(k); });
      else { const k = mode === 'top' ? 't' : mode === 'bottom' ? 'b' : mode === 'left' ? 'l' : 'r'; if (edge[k]) b.add(k); }
      patchFmt(ydoc, tabId, r, c, { bd: b.size ? [...b].join('') : null });
    }));
  };
  const clearFormat = () => { if (!tab) return; tx(() => forEachSel((r, c) => { fmtMap(ydoc).delete(mkey(tabId, r, c)); tBold(tab.map).delete(cellKey(r, c)); })); };
  const startPainter = () => { setPainter({ fmt: fmtMap(ydoc).get(mkey(tabId, sel.r, sel.c)) ?? '', bold: !!(tab && tBold(tab.map).get(cellKey(sel.r, sel.c))) }); onToast('Paint format: now select the cells to format'); };
  const applyPainter = (pt: { fmt: string; bold: boolean }) => {
    if (!tab) return; const x = range(selRef.current);
    tx(() => { for (let r = x.r1; r <= Math.min(x.r2, rows - 1); r++) for (let c = x.c1; c <= x.c2; c++) { const k = mkey(tabId, r, c); if (pt.fmt) fmtMap(ydoc).set(k, pt.fmt); else fmtMap(ydoc).delete(k); if (pt.bold) tBold(tab.map).set(cellKey(r, c), true); else tBold(tab.map).delete(cellKey(r, c)); } });
  };
  const toggleMerge = () => {
    if (!tab) return;
    const overlapping = merges.filter(m => !(m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2));
    tx(() => {
      const l = mergeList(ydoc);
      const keep = l.toArray().filter(x => { try { const m = JSON.parse(x) as MergeRange; return !(m.tab === tabId && !(m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2)); } catch { return true; } });
      if (l.length) l.delete(0, l.length);
      l.push(keep);
      if (!overlapping.length && (R.r1 !== R.r2 || R.c1 !== R.c2)) {
        l.push([JSON.stringify({ tab: tabId, r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 } satisfies MergeRange)]);
        forEachSel((r, c) => { if (!(r === R.r1 && c === R.c1)) tCells(tab.map).delete(cellKey(r, c)); });
      }
    });
  };
  const hide = (axis: 'row' | 'col') => { tx(() => { if (axis === 'row') { for (let r = R.r1; r <= R.r2; r++) extMap(ydoc).set(`${tabId}|hr|${r}`, '1'); } else for (let c = R.c1; c <= R.c2; c++) extMap(ydoc).set(`${tabId}|hc|${c}`, '1'); }); };
  const hiddenCount = (() => { let n = 0; extMap(ydoc).forEach((_v, k) => { if (k.startsWith(tabId + '|hr|') || k.startsWith(tabId + '|hc|')) n++; }); return n; })();
  const unhideAll = () => tx(() => { [...extMap(ydoc).keys()].forEach(k => { if (k.startsWith(tabId + '|hr|') || k.startsWith(tabId + '|hc|')) extMap(ydoc).delete(k); }); });
  const toggleBand = () => tx(() => { const k = `${tabId}|band`; if (extMap(ydoc).get(k)) extMap(ydoc).delete(k); else extMap(ydoc).set(k, '1'); });
  const chartData = (d: ChartDef): ChartData => {
    const r0 = d.hdr && d.r2 > d.r1 ? d.r1 + 1 : d.r1; const labels: string[] = []; const cols = Math.max(1, d.c2 - d.c1);
    const names = Array.from({ length: cols }, (_, i) => (d.hdr && d.r2 > d.r1 ? shown(d.r1, d.c1 + (d.c2 > d.c1 ? i + 1 : 0)) : '') || (cols > 1 ? `Series ${i + 1}` : 'Value'));
    const series = names.map(name => ({ name, values: [] as number[] }));
    for (let r = r0; r <= d.r2; r++) {
      labels.push(d.c2 > d.c1 ? shown(r, d.c1) : String(r - r0 + 1));
      series.forEach((sr, i) => { const v = evaluator.value(null, r, d.c2 > d.c1 ? d.c1 + 1 + i : d.c1); sr.values.push(typeof v === 'number' ? v : Number(v) || 0); });
    }
    return { labels, series };
  };
  const saveChart = (v: { type: ChartDef['type']; title: string; range: string; hdr: boolean }, existing?: ChartDef | null): string | null => {
    const rg = parseRange(v.range); if (!rg) return 'Type a range like A1:C10';
    const def: ChartDef = existing ? { ...existing, type: v.type, title: v.title.slice(0, 80), hdr: v.hdr, ...rg } : { id: newId(), tab: tabId, type: v.type, title: v.title.slice(0, 80), hdr: v.hdr, ...rg, x: Math.round((lefts[rg.c2 + 1] ?? 0) / Z + 30), y: Math.round((tops[Math.max(0, idxOf(rg.r1))] ?? 0) / Z), w: 460, h: 300 };
    tx(() => { const l = chartList(ydoc); const i = l.toArray().findIndex(x => { try { return (JSON.parse(x) as ChartDef).id === def.id; } catch { return false; } }); if (i >= 0) { l.delete(i, 1); l.insert(i, [JSON.stringify(def)]); } else l.push([JSON.stringify(def)]); });
    return null;
  };
  const patchChart = (d: ChartDef) => tx(() => { const l = chartList(ydoc); const i = l.toArray().findIndex(x => { try { return (JSON.parse(x) as ChartDef).id === d.id; } catch { return false; } }); if (i >= 0) { l.delete(i, 1); l.insert(i, [JSON.stringify(d)]); } });
  const deleteChart = (id: string) => tx(() => { const l = chartList(ydoc); const i = l.toArray().findIndex(x => { try { return (JSON.parse(x) as ChartDef).id === id; } catch { return false; } }); if (i >= 0) l.delete(i, 1); });
  const [chartTmp, setChartTmp] = useState<Record<string, { x: number; y: number; w: number; h: number }>>({});
  const dragChart = (d: ChartDef, mode: 'move' | 'size', e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    const sx0 = e.clientX, sy0 = e.clientY; let last = { x: d.x, y: d.y, w: d.w, h: d.h };
    const move = (ev: MouseEvent) => { const dx = (ev.clientX - sx0) / Z, dy = (ev.clientY - sy0) / Z; last = mode === 'move' ? { ...last, x: Math.max(0, d.x + dx), y: Math.max(0, d.y + dy) } : { ...last, w: Math.max(240, d.w + dx), h: Math.max(160, d.h + dy) }; setChartTmp(t => ({ ...t, [d.id]: last })); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); patchChart({ ...d, ...last }); setChartTmp(t => { const n = { ...t }; delete n[d.id]; return n; }); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  const cur = fmtOf(sel.r, sel.c);
  const boldOn = !!(tab && tBold(tab.map).get(cellKey(sel.r, sel.c)));
  const setDecimals = (d: 1 | -1) => {
    const v = evaluator.value(null, sel.r, sel.c);
    const base = cur.dp ?? (cur.nf === 'pct' ? 0 : cur.nf === 'num' || cur.nf === 'cur' ? 2 : typeof v === 'number' ? (String(v).split('.')[1]?.length ?? 0) : 0);
    applyFmt({ dp: Math.max(0, Math.min(8, base + d)), ...(cur.nf ? {} : { nf: 'plain' as const }) });
  };

  // a display-index based cursor, so arrows skip rows a filter hides
  const step = (r: number, dir: number) => { const i = idxOf(r); return rowAt((i < 0 ? 0 : i) + dir); };
  const stepCol = (c: number, dir: number) => { let n = c + dir; while (n > 0 && n < ncols - 1 && !widths[n]) n += dir; return Math.max(0, Math.min(ncols - 1, n)); };
  const moveTo = (r: number, c: number, extend = false) => {
    const rr = Math.max(0, Math.min(MAX_ROWS - 1, r)), cc = Math.max(0, Math.min(MAX_COLS - 1, c));
    const next = extend ? { ...selRef.current, r2: rr, c2: cc } : { r: rr, c: cc, r2: rr, c2: cc };
    selRef.current = next; setSel(next);   // the ref moves at once so keys pressed in quick succession build on each other
    const el = body.current; if (!el) return;
    const i = Math.max(0, idxOf(rr));
    const top = tops[i], bottom = tops[i + 1], left = lefts[cc] ?? cc * DEF_W, right = left + (widths[cc] ?? DEF_W);
    if (i >= frozen && top < el.scrollTop + frozenH) el.scrollTop = top - frozenH;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
    if (cc >= fc) { if (left < el.scrollLeft + fcW) el.scrollLeft = left - fcW; else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth; }
  };
  // Comments panel: "jump to this cell" (switching tab first), and while it is open the cell you select becomes the one a new comment goes on.
  const pendingJump = useRef<{ r: number; c: number } | null>(null);
  const moveToRef = useRef(moveTo); moveToRef.current = moveTo;
  useEffect(() => {
    if (!jump) return;
    if (jump.tabId !== tabId) { pendingJump.current = { r: jump.r, c: jump.c }; setActiveId(jump.tabId); } else moveToRef.current(jump.r, jump.c);
  }, [jump]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const j = pendingJump.current; if (j) { pendingJump.current = null; setTimeout(() => moveToRef.current(j.r, j.c), 30); } }, [tabId]);
  useEffect(() => { if (commentsOpen && tabId) onCommentAt({ tabId, r: sel.r, c: sel.c }, true); }, [commentsOpen, tabId, sel.r, sel.c]); // eslint-disable-line react-hooks/exhaustive-deps
  const startEdit = (r: number, c: number, text?: string) => { if (!canEditCell(r, c)) { onToast(denyMsg(r, c)); return; } const v = getValid(ydoc, tabId, r, c); if (v?.t === 'check' && text === undefined) { toggleCheck(r, c); return; } setEdit({ r, c, text: text ?? raw(r, c) }); };
  const toggleCheck = (r: number, c: number) => { const on = /^true$/i.test(raw(r, c)); setCell(r, c, on ? 'FALSE' : 'TRUE'); };
  const commitEdit = (then?: 'down' | 'right' | 'stay') => {
    const e = editRef.current; if (!e) return;
    const { r, c, text } = e;
    setEdit(null);
    if (text !== raw(r, c)) setCell(r, c, text);
    if (!text.startsWith('=') && canEditCell(r, c)) { const marks = hasRichMarks(text); if (marks && !fmtOf(r, c).rt) tx(() => patchFmt(ydoc, tabId, r, c, { rt: 1 })); else if (!marks && fmtOf(r, c).rt) tx(() => patchFmt(ydoc, tabId, r, c, { rt: null })); }
    if (then === 'down') moveTo(step(r, 1), c); else if (then === 'right') moveTo(r, c + 1);
    setTimeout(() => wrap.current?.focus(), 0);
  };

  // ── copy / cut / paste (formulas follow the move, formats come along) ──
  const grabCells = (s: Sel): ClipCell[][] => {
    const x = range(s); const out: ClipCell[][] = [];
    for (let r = x.r1; r <= x.r2; r++) { const row: ClipCell[] = []; for (let c = x.c1; c <= x.c2; c++) row.push({ raw: raw(r, c), fmt: fmtMap(ydoc).get(mkey(tabId, r, c)) ?? '', bold: !!(tab && tBold(tab.map).get(cellKey(r, c))), valid: validMap(ydoc).get(mkey(tabId, r, c)) ?? '' }); out.push(row); }
    return out;
  };
  const gridText = (cells: ClipCell[][]) => cells.map(row => row.map(x => (x.raw.startsWith('=') ? x.raw : x.raw)).join('\t')).join('\n');
  const doCopy = (cut: boolean): string => {
    const cells = grabCells(sel); const text = gridText(cells);
    clip.current = { text, r1: R.r1, c1: R.c1, cells };
    if (cut) clearRange();
    return text;
  };
  const paste = (text: string) => {
    if (!tab) return;
    const mine = clip.current && clip.current.text === text.replace(/\r\n?/g, '\n').replace(/\n$/, '') ? clip.current : null;
    const lines = (mine ? mine.cells.map(row => row.map(x => x.raw)) : text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(l => l.split('\t')));
    const dr = mine ? R.r1 - mine.r1 : 0, dc = mine ? R.c1 - mine.c1 : 0;
    tx(() => {
      lines.forEach((cols, i) => cols.forEach((v, j) => {
        const r = R.r1 + i, c = R.c1 + j; if (r >= MAX_ROWS || c >= MAX_COLS || !canEditCell(r, c)) return;
        const cells = tCells(tab.map), k = cellKey(r, c);
        const val = mine && v.startsWith('=') ? shiftFormula(v, dr, dc) : v;
        if (val === '') cells.delete(k); else cells.set(k, val);
        if (mine) {
          const src = mine.cells[i][j];
          if (src.fmt) fmtMap(ydoc).set(mkey(tabId, r, c), src.fmt); else fmtMap(ydoc).delete(mkey(tabId, r, c));
          if (src.valid) validMap(ydoc).set(mkey(tabId, r, c), src.valid); else validMap(ydoc).delete(mkey(tabId, r, c));
          if (src.bold) tBold(tab.map).set(k, true); else tBold(tab.map).delete(k);
        }
      }));
      const lastR = R.r1 + lines.length - 1, lastC = R.c1 + Math.max(...lines.map(l => l.length)) - 1;
      if (lastR >= Number(tab.map.get('rows') ?? 100) - 1) tab.map.set('rows', Math.min(MAX_ROWS, lastR + 21));
      if (lastC >= Number(tab.map.get('ncols') ?? 12) - 1) tab.map.set('ncols', Math.min(MAX_COLS, lastC + 3));
    });
    setSel({ r: R.r1, c: R.c1, r2: Math.min(MAX_ROWS - 1, R.r1 + lines.length - 1), c2: Math.min(MAX_COLS - 1, R.c1 + Math.max(...lines.map(l => l.length)) - 1) });
  };

  // ── autofill (drag the little square) and Ctrl+D / Ctrl+R ──
  const autofill = (src: { r1: number; c1: number; r2: number; c2: number }, to: { r: number; c: number }) => {
    if (!tab) return;
    const vertical = Math.abs(to.r - (to.r < src.r1 ? src.r1 : src.r2)) >= Math.abs(to.c - (to.c < src.c1 ? src.c1 : src.c2)) || (to.c >= src.c1 && to.c <= src.c2);
    const sh = src.r2 - src.r1 + 1, sw = src.c2 - src.c1 + 1;
    const fromR = vertical ? (to.r > src.r2 ? src.r2 + 1 : to.r < src.r1 ? to.r : src.r1) : src.r1, toR = vertical ? (to.r > src.r2 ? to.r : to.r < src.r1 ? src.r1 - 1 : src.r2) : src.r2;
    const fromC = !vertical ? (to.c > src.c2 ? src.c2 + 1 : to.c < src.c1 ? to.c : src.c1) : src.c1, toC = !vertical ? (to.c > src.c2 ? to.c : to.c < src.c1 ? src.c1 - 1 : src.c2) : src.c2;
    if (fromR > toR || fromC > toC || toR >= MAX_ROWS || toC >= MAX_COLS) return;
    tx(() => {
      const cells = tCells(tab.map), bold = tBold(tab.map);
      const series = (line: Array<{ r: number; c: number }>) => {                       // 1, 2 → 3, 4, 5 …
        const vals = line.map(p => raw(p.r, p.c));
        if (line.length < 2 || vals.some(v => v === '' || Number.isNaN(Number(v)))) return null;
        const n = vals.map(Number), d = n[1] - n[0];
        return n.slice(1).every((x, i) => Math.abs(x - n[i] - d) < 1e-9) ? d : null;
      };
      for (let r = fromR; r <= toR; r++) for (let c = fromC; c <= toC; c++) {
        const sr = vertical ? src.r1 + ((((r - src.r1) % sh) + sh) % sh) : r, sc = vertical ? c : src.c1 + ((((c - src.c1) % sw) + sw) % sw);
        const line = vertical ? Array.from({ length: sh }, (_, i) => ({ r: src.r1 + i, c })) : Array.from({ length: sw }, (_, i) => ({ r, c: src.c1 + i }));
        const step_ = series(line);
        let v = raw(sr, sc);
        if (step_ !== null && !v.startsWith('=')) { const base = vertical ? (r < src.r1 ? Number(raw(src.r1, c)) - step_ * (src.r1 - r) : Number(raw(src.r2, c)) + step_ * (r - src.r2)) : (c < src.c1 ? Number(raw(r, src.c1)) - step_ * (src.c1 - c) : Number(raw(r, src.c2)) + step_ * (c - src.c2)); v = String(Math.round(base * 1e9) / 1e9); }
        else if (v.startsWith('=')) v = shiftFormula(v, r - sr, c - sc);
        if (!canEditCell(r, c)) continue;
        const k = cellKey(r, c); if (v === '') cells.delete(k); else cells.set(k, v);
        const f = fmtMap(ydoc).get(mkey(tabId, sr, sc)); if (f) fmtMap(ydoc).set(mkey(tabId, r, c), f); else fmtMap(ydoc).delete(mkey(tabId, r, c));
        const vr = validMap(ydoc).get(mkey(tabId, sr, sc)); if (vr) validMap(ydoc).set(mkey(tabId, r, c), vr); else validMap(ydoc).delete(mkey(tabId, r, c));
        if (bold.get(cellKey(sr, sc))) bold.set(k, true); else bold.delete(k);
      }
      if (toR >= Number(tab.map.get('rows') ?? 100) - 1) tab.map.set('rows', Math.min(MAX_ROWS, toR + 21));
    });
    setSel({ r: Math.min(src.r1, fromR), c: Math.min(src.c1, fromC), r2: Math.max(src.r2, toR), c2: Math.max(src.c2, toC) });
  };
  const fillDir = (dir: 'down' | 'right') => { if (dir === 'down') autofill({ r1: R.r1, c1: R.c1, r2: R.r1, c2: R.c2 }, { r: R.r2, c: R.c2 }); else autofill({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c1 }, { r: R.r2, c: R.c2 }); };

  // ── insert / delete / sort ──
  const shift = (axis: 'row' | 'col', at: number, delta: 1 | -1) => {
    if (!tab) return;
    tx(() => {
      moveKeys(tCells(tab.map) as Y.Map<unknown>, axis, at, delta); moveKeys(tBold(tab.map) as Y.Map<unknown>, axis, at, delta);
      shiftMeta(ydoc, tabId, axis, at, delta);
      for (const t of tabs) { const cm = tCells(t.map); cm.forEach((v, k) => { if (v.startsWith('=')) { const nv = adjustFormula(v, t.name, tab.name, axis, at, delta); if (nv !== v) cm.set(k, nv); } }); }
      if (axis === 'row') tab.map.set('rows', Math.min(MAX_ROWS, Math.max(30, rows + delta)));
      else tab.map.set('ncols', Math.min(MAX_COLS, Math.max(6, ncols + delta)));
    });
    onShiftComments(tabId, axis, at, delta);
  };
  const insertMany = (axis: 'row' | 'col', at: number, n: number) => { for (let i = 0; i < n; i++) shift(axis, at, 1); };
  const deleteMany = (axis: 'row' | 'col', from: number, to: number) => { for (let i = to; i >= from; i--) shift(axis, i, -1); setSel(s => ({ ...s, r2: s.r, c2: s.c })); };

  const sortBy = (c: number, dir: 1 | -1) => {
    if (!tab) return;
    const head = filtersOn ? hdrRows : frozen;
    let last = -1; tCells(tab.map).forEach((v, k) => { if (v !== '') last = Math.max(last, parseKey(k)[0]); });
    const list: Array<{ r: number; key: string | number }> = [];
    for (let r = head; r <= last; r++) { const v = evaluator.value(null, r, c); list.push({ r, key: v instanceof SheetError ? String(v) : typeof v === 'number' ? v : (v ?? '') === '' ? '￿' : String(v).toLowerCase() }); }
    const blank = (x: { key: string | number }) => x.key === '￿';
    list.sort((a, b) => (blank(a) ? 1 : blank(b) ? -1 : (typeof a.key === 'number' && typeof b.key === 'number' ? a.key - b.key : String(a.key).localeCompare(String(b.key), undefined, { numeric: true })) * dir));
    tx(() => {
      const cells = tCells(tab.map), bold = tBold(tab.map);
      const snap = new Map<string, { v: string; b: boolean; f?: string; vr?: string; n?: string }>();
      for (const { r } of list) for (let cc = 0; cc < ncols; cc++) { const k = cellKey(r, cc); snap.set(k, { v: cells.get(k) ?? '', b: !!bold.get(k), f: fmtMap(ydoc).get(mkey(tabId, r, cc)), vr: validMap(ydoc).get(mkey(tabId, r, cc)), n: notesMap(ydoc).get(mkey(tabId, r, cc)) }); }
      list.forEach(({ r: from }, i) => {
        const to = head + i;
        for (let cc = 0; cc < ncols; cc++) {
          const s = snap.get(cellKey(from, cc))!, k = cellKey(to, cc);
          const val = s.v.startsWith('=') ? shiftFormula(s.v, to - from, 0) : s.v;
          if (val === '') cells.delete(k); else cells.set(k, val);
          if (s.b) bold.set(k, true); else bold.delete(k);
          for (const [m, x] of [[fmtMap(ydoc), s.f], [validMap(ydoc), s.vr], [notesMap(ydoc), s.n]] as Array<[Y.Map<string>, string | undefined]>) { if (x) m.set(mkey(tabId, to, cc), x); else m.delete(mkey(tabId, to, cc)); }
        }
      });
    });
  };

  // ── tabs ──
  const addTab = () => {
    const id = newId(); const name = `Sheet${tabs.length + 1}`;
    tx(() => { tabsMap(ydoc).set(id, newTabMap(name, (tabs[tabs.length - 1]?.order ?? 0) + 1)); });
    setActiveId(id); setSel({ r: 0, c: 0, r2: 0, c2: 0 });
  };
  const renameTab = (id: string, name: string) => {
    const t = tabs.find(x => x.id === id); const n = name.trim().slice(0, 60); if (!t || !n || n === t.name) return;
    if (tabs.some(x => x.id !== id && x.name.toLowerCase() === n.toLowerCase())) { onToast('Another tab already has that name'); return; }
    tx(() => { t.map.set('name', n); for (const x of tabs) { const cm = tCells(x.map); cm.forEach((v, k) => { if (v.startsWith('=')) { const nv = renameTabRefs(v, t.name, n); if (nv !== v) cm.set(k, nv); } }); } });
  };
  const deleteTab = (id: string) => { if (tabs.length < 2) { onToast('A spreadsheet needs at least one tab'); return; } if (!window.confirm('Delete this tab and everything on it?')) return; tx(() => tabsMap(ydoc).delete(id)); if (activeId === id) setActiveId(null); };
  const moveTab = (id: string, dir: -1 | 1) => { const i = tabs.findIndex(t => t.id === id), j = i + dir; if (i < 0 || j < 0 || j >= tabs.length) return; tx(() => { tabs.forEach((t, k) => t.map.set('order', k === i ? j : k === j ? i : k)); }); };
  const dupTab = (id: string) => {
    const t = tabs.find(x => x.id === id); if (!t) return;
    const nid = newId(), m = cloneTabMap(t.map); m.set('name', `${t.name} copy`.slice(0, 60)); m.set('order', (tabs[tabs.length - 1]?.order ?? 0) + 1); m.delete('feed');
    tx(() => { tabsMap(ydoc).set(nid, m); for (const mp of [fmtMap(ydoc), validMap(ydoc), notesMap(ydoc), extMap(ydoc)]) mp.forEach((v, k) => { if (k.startsWith(id + '|')) mp.set(nid + k.slice(id.length), v); });
      for (const l of [mergeList(ydoc), chartList(ydoc)]) { const add: string[] = []; l.forEach(x => { try { const o = JSON.parse(x) as { tab: string; id?: string }; if (o.tab === id) add.push(JSON.stringify({ ...o, tab: nid, ...(o.id ? { id: newId() } : {}) })); } catch { /* skip */ } }); if (add.length) l.push(add); } });
    setActiveId(nid);
  };

  // ── data clean-up on the selected cells ──
  const cleanup = (fn: (v: string) => string, label: string) => {
    if (!tab) return; if (isPivot) { onToast(denyMsg(0, 0)); return; }
    let n = 0;
    tx(() => forEachSel((r, c) => { if (!canEditCell(r, c)) return; const v = tCells(tab.map).get(cellKey(r, c)) ?? ''; if (v === '' || v.startsWith('=')) return; const nv = fn(v); if (nv !== v) { tCells(tab.map).set(cellKey(r, c), nv); n++; } }));
    onToast(n ? `${label}: ${n} cell${n === 1 ? '' : 's'} changed` : `${label}: nothing to change`);
  };
  const trimSel = () => cleanup(v => v.replace(/\s+/g, ' ').trim(), 'Trim whitespace');
  const caseSel = (k: 'upper' | 'lower' | 'proper') => cleanup(v => (k === 'upper' ? v.toUpperCase() : k === 'lower' ? v.toLowerCase() : v.toLowerCase().replace(/(^|[^a-z'])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase())), 'Change case');
  const numbersSel = () => cleanup(v => {
    const t = v.trim(); if (!/^[(-]?\$?\s*-?\d[\d,]*(\.\d+)?\)?%?$/.test(t)) return v;
    const neg = /^\(.*\)$/.test(t) || /^-/.test(t) || /^\$\s*-/.test(t); let n = Number(t.replace(/[^0-9.]/g, '')); if (Number.isNaN(n)) return v; if (/%$/.test(t)) n /= 100;
    return String(neg ? -n : n);
  }, 'Text to numbers');
  const dupRowsIn = (cols: number[], from: number, to: number) => {
    const seen = new Set<string>(), dups: number[] = [];
    for (let r = from; r <= to; r++) { const key = cols.map(c => shown(r, c).trim().toLowerCase()).join('\u0001'); if (cols.every(c => shown(r, c).trim() === '')) continue; if (seen.has(key)) dups.push(r); else seen.add(key); }
    return dups;
  };
  const highlightDuplicates = () => {
    if (!tab) return; const cols = Array.from({ length: R.c2 - R.c1 + 1 }, (_, i) => R.c1 + i); const dups = dupRowsIn(cols, R.r1, Math.min(R.r2, rows - 1));
    if (!dups.length) { onToast('No duplicates in the selection'); return; }
    tx(() => { for (const r of dups) for (const c of cols) patchFmt(ydoc, tabId, r, c, { bg: '#fde68a' }); });
    onToast(`${dups.length} duplicate row${dups.length === 1 ? '' : 's'} highlighted (the first of each is left alone)`);
  };
  const removeDuplicates = (cols: number[], hasHeader: boolean): string | null => {
    if (!tab) return 'Nothing to do';
    if (feedCols || isPivot) return 'Rows on a live CRM tab come from the CRM — use the filter to hide rows instead';
    if (!cols.length) return 'Tick at least one column';
    const dups = dupRowsIn(cols.map(i => R.c1 + i), R.r1 + (hasHeader ? 1 : 0), Math.min(R.r2, rows - 1));
    if (!dups.length) return 'No duplicate rows found';
    if (dups.some(r => !canEditCell(r, 0))) return 'Some of those rows are protected';
    for (const r of [...dups].sort((a, b) => b - a)) shift('row', r, -1);
    setSel(x => ({ ...x, r2: Math.max(x.r, x.r2 - dups.length) }));
    onToast(`Removed ${dups.length} duplicate row${dups.length === 1 ? '' : 's'}`);
    return null;
  };
  const splitText = (delim: string): string | null => {
    if (!tab || delim === '') return 'Pick a separator';
    let n = 0, wide = 0;
    tx(() => forEachSel((r, c) => {
      if (!canEditCell(r, c)) return; const v = tCells(tab.map).get(cellKey(r, c)) ?? ''; if (v === '' || v.startsWith('=') || !v.includes(delim)) return;
      const parts = v.split(delim).map(x => x.trim()).slice(0, 30);
      parts.forEach((x, i) => { if (c + i < MAX_COLS && canEditCell(r, c + i)) { if (x === '') tCells(tab.map).delete(cellKey(r, c + i)); else tCells(tab.map).set(cellKey(r, c + i), x); } });
      wide = Math.max(wide, c + parts.length); n++;
    }));
    if (!n) return 'No selected cell contains that separator';
    if (wide > ncols - 1) tx(() => tab.map.set('ncols', Math.min(MAX_COLS, wide + 2)));
    onToast(`Split ${n} cell${n === 1 ? '' : 's'}`);
    return null;
  };

  // ── pivot tables: a tab whose cells are computed from another range (see lib buildPivot) ──
  const savePivot = (f: PivotForm, editTab: TabInfo | undefined, srcTab: TabInfo | undefined): string | null => {
    const rg = parseRange(f.range); if (!rg || !srcTab) return 'Type a range like A1:H200';
    if (rg.r2 <= rg.r1) return 'The range needs a header row and at least one data row';
    if (parsePivot(srcTab.map.get('pivot'))) return 'Pick a range on a normal sheet, not on another pivot table';
    const def: PivotDef = { src: srcTab.name, ...rg, rowCol: rg.c1 + f.rowCol, colCol: f.colCol === null ? null : rg.c1 + f.colCol, valCol: rg.c1 + f.valCol, agg: f.agg };
    if (editTab) { tx(() => editTab.map.set('pivot', JSON.stringify(def))); return null; }
    const id = newId(); let n = 1; while (tabs.some(x => x.name === `Pivot ${n}`)) n++;
    tx(() => { const m = newTabMap(`Pivot ${n}`, (tabs[tabs.length - 1]?.order ?? 0) + 1, 100, 12, 1); m.set('pivot', JSON.stringify(def)); tabsMap(ydoc).set(id, m); });
    setActiveId(id); setSel({ r: 0, c: 0, r2: 0, c2: 0 });
    return null;
  };

  // ── data from other spreadsheets: =IMPORTRANGE("name or link","Sheet1!A1:D20"), re-read every couple of minutes ──
  const importKeys = useMemo(() => { const k = new Set<string>(); for (const t of tabs) tCells(t.map).forEach(v => { const m = IMPORT_RE.exec(v); if (m) k.add(`${m[1]}\u0000${m[2]}`); }); return [...k].sort().join('\n'); }, [tabs, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const extCache = useRef(new Map<string, { at: number; data: Val[][] }>());
  useEffect(() => {
    if (!importKeys) return;
    let off = false;
    const hdr: Record<string, string> = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    const load = async (a: string, b: string): Promise<Val[][]> => {
      try {
        let id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(a)?.[0];
        if (!id) { const r = await fetch(`/api/crm/drive?view=search&q=${encodeURIComponent(a)}`, { headers: hdr }); const j = await r.json(); id = (j.docs as Array<{ id: string; title: string; kind?: string }> | undefined)?.find(d => d.kind === 'sheet' && d.title.trim().toLowerCase() === a.trim().toLowerCase())?.id; }
        if (!id) return [[new SheetError('#REF!')]];
        const r = await fetch(`/api/crm/drive/doc-state/${id}`, { headers: hdr }); const j = await r.json();
        if (!r.ok || !j.state || j.doc?.kind !== 'sheet') return [[new SheetError('#REF!')]];
        const tmp = new Y.Doc(); try { Y.applyUpdate(tmp, fromBase64(j.state)); return readRangeFromDoc(tmp, b); } finally { tmp.destroy(); }
      } catch { return [[new SheetError('#REF!')]]; }
    };
    const run = async () => {
      let changed = false;
      for (const k of importKeys.split('\n')) {
        const [a, b] = k.split('\u0000'); const key = `${a}|${b}`; const hit = extCache.current.get(key);
        if (hit && Date.now() - hit.at < 110_000) continue;
        const data = await load(a, b); if (off) return;
        extCache.current.set(key, { at: Date.now(), data }); changed = true;
      }
      if (changed && !off) setExtData(new Map([...extCache.current].map(([k, v]) => [k, v.data])));
    };
    void run(); const iv = setInterval(() => { if (document.visibilityState === 'visible') void run(); }, 120_000);
    return () => { off = true; clearInterval(iv); };
  }, [importKeys, authToken]);

  // ── export ──
  const textOf = (t: TabInfo) => { const ev = new Evaluator(getter, t.name, extData); return (r: number, c: number) => { const sv = fmtMap(ydoc).get(mkey(t.id, r, c)); let f: CellFmt = {}; try { f = sv ? JSON.parse(sv) : {}; } catch { /* plain */ } const out = formatVal(ev.value(null, r, c), f); return out.startsWith('\u0001spark:') ? '' : f.rt || /\{#[0-9a-fA-F]{6}\|/.test(out) ? stripRich(out) : out; }; };
  const gridOf = (t: TabInfo): string[][] => { const pg = pivotGrids.get(t.name); return pg ?? tabGrid(t.map, textOf(t)); };
  const downloadPdf = async () => {
    if (!tab) return;
    try {
      const g = gridOf(tab); if (!g.length) { onToast('Nothing to put in a PDF on this tab'); return; }
      const { sheetToPdf } = await import('@/lib/sheet-pdf');
      const { saveBytes } = await import('@/lib/doc-pdf');
      const base = (title || 'spreadsheet').replace(/[^\w\- ]+/g, '').trim() || 'spreadsheet';
      saveBytes(await sheetToPdf(ydoc, tab, g, title), `${base} - ${tab.name}.pdf`);
    } catch (e) { console.error('[sheet pdf]', e); onToast('Could not make the PDF'); }
  };
  const download = async (kind: 'csv' | 'xlsx') => {
    if (!tab) return;
    const base = (title || 'spreadsheet').replace(/[^\w\- ]+/g, '').trim() || 'spreadsheet';
    try {
      if (kind === 'csv') {
        const csv = gridOf(tab).map(r => r.map(csvEscape).join(',')).join('\n');
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv' })); a.download = `${base} - ${tab.name}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      } else {
        const { sheetToXlsxBuffer } = await import('@/lib/sheet-xlsx');
        const buf = await sheetToXlsxBuffer(ydoc, tabs, gridOf);
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })); a.download = `${base}.xlsx`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      }
    } catch { onToast('Could not make that download'); }
  };
  // Print: this tab's used cells as a clean table on its own page (landscape), opened in a new window.
  const printTab = () => {
    if (!tab) return;
    const g = gridOf(tab); if (!g.length) { onToast('Nothing to print on this tab'); return; }
    // A sheet with any look to it (colours, merges, widths…) prints as it appears; a plain one keeps the simple table below.
    const looks = [...fmtMap(ydoc).keys()].some(k => k.startsWith(`${tab.id}|`)) || mergeList(ydoc).toArray().some(m => { try { return (JSON.parse(m) as { tab: string }).tab === tab.id; } catch { return false; } });
    if (looks) {
      const w2 = window.open('', '_blank'); if (!w2) { onToast('Allow pop-ups for this site to print'); return; }
      w2.document.write(sheetPrintHtml(ydoc, tab, g, title)); w2.document.close(); w2.focus(); setTimeout(() => w2.print(), 400);
      return;
    }
    const esc = (v: string) => v.replace(/[&<>]/g, ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
    const head = Math.max(1, frozen) ;
    const cell = (v: string, tag: 'td' | 'th') => `<${tag}${/^-?[\d,.$%]+$/.test(v) && v !== '' ? ' class="n"' : ''}>${esc(v)}</${tag}>`;
    const html = `<!doctype html><html><head><meta charset="utf-8">${PRINT_CSP}<title>${esc(title)} — ${esc(tab.name)}</title><style>@page{size:landscape;margin:12mm}body{font:11px/1.35 Arial,Helvetica,sans-serif;color:#111;margin:0}h1{font-size:14px;margin:0 0 2px}p{margin:0 0 8px;color:#666}table{border-collapse:collapse;width:100%}thead{display:table-header-group}tr{break-inside:avoid}td,th{border:1px solid #bbb;padding:3px 5px;text-align:left;vertical-align:top;word-break:break-word}th{background:#efefef}tbody tr:nth-child(even) td{background:#fafafa}.n{text-align:right}</style></head><body><h1>${esc(title)}</h1><p>${esc(tab.name)} · printed ${new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago' })}</p><table><thead>${g.slice(0, head).map(r => `<tr>${r.map(v => cell(v, 'th')).join('')}</tr>`).join('')}</thead><tbody>${g.slice(head).map(r => `<tr>${r.map(v => cell(v, 'td')).join('')}</tr>`).join('')}</tbody></table></body></html>`;
    const w = window.open('', '_blank'); if (!w) { onToast('Allow pop-ups for this site to print'); return; }
    w.document.write(html); w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
  };

  // Feed tabs: ask the server for the latest CRM rows and write them into the shared sheet (everyone sees it live).
  const refreshFeed = useCallback(async (quiet = false) => {
    const feeds = listTabs(ydoc).map(t => t.map.get('feed')).filter((f): f is string => typeof f === 'string');
    if (!feeds.length) return;
    setRefreshing(true);
    try {
      const r = await fetch(`/api/crm/drive/sheet-feed/${docId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) }, body: JSON.stringify({ feeds }) });
      const j = await r.json().catch(() => ({})) as { error?: string; message?: string; feeds?: FeedData[] };
      if (!r.ok || !j.feeds) throw new Error(j?.error || 'Could not refresh');
      tx(() => { for (const f of j.feeds!) { const t = listTabs(ydoc).find(x => x.map.get('feed') === f.feed); if (t) applyFeed(t.map, f); } });
      if (!quiet) onToast(j.message || 'Refreshed from the CRM');
    } catch (e) { if (!quiet) onToast((e as Error).message); }
    finally { setRefreshing(false); }
  }, [ydoc, docId, authToken, tx, onToast]);
  const feedTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(() => {
    const t = setTimeout(() => {
      const stale = listTabs(ydoc).some(x => x.map.get('feed') && Date.now() - Number(x.map.get('feedAt') ?? 0) > 60_000);
      if (stale) void refreshFeed(true);
    }, 1500);
    feedTimer.current = setInterval(() => { if (document.visibilityState === 'visible') void refreshFeed(true); }, 5 * 60_000);
    return () => { clearTimeout(t); clearInterval(feedTimer.current); };
  }, [ydoc, refreshFeed]);

  // ── find & replace ──
  const matches = useMemo(() => {
    if (!find || !find.q || !tab) return [] as Array<{ r: number; c: number }>;
    const q = find.q.toLowerCase(); const out: Array<{ r: number; c: number }> = [];
    tCells(tab.map).forEach((v, k) => { if (v === '') return; const [r, c] = parseKey(k); const t = v.startsWith('=') ? shown(r, c) + ' ' + v : v; if (t.toLowerCase().includes(q)) out.push({ r, c }); });
    return out.sort((a, b) => a.r - b.r || a.c - b.c);
  }, [find?.q, tab, version, evaluator]); // eslint-disable-line react-hooks/exhaustive-deps
  const matchSet = useMemo(() => new Set(matches.map(m => cellKey(m.r, m.c))), [matches]);
  const goMatch = (i: number) => { if (!matches.length) return; const k = ((i % matches.length) + matches.length) % matches.length; setFind(f => (f ? { ...f, idx: k } : f)); moveTo(matches[k].r, matches[k].c); };
  const replaceOne = () => { if (!find || !matches.length) return; const m = matches[find.idx % matches.length]; const v = raw(m.r, m.c); setCell(m.r, m.c, v.replace(new RegExp(find.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), find.rep)); };
  const replaceAll = () => { if (!find || !tab || !matches.length) return; const re = new RegExp(find.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'); tx(() => { for (const m of matches) { if (!canEditCell(m.r, m.c)) continue; const v = raw(m.r, m.c); tCells(tab.map).set(cellKey(m.r, m.c), v.replace(re, find.rep)); } }); onToast(`Replaced in ${matches.length} cell${matches.length === 1 ? '' : 's'}`); };

  // ── pointer + keyboard ──
  const cellAt = (clientX: number, clientY: number): { r: number; c: number } | null => {
    const el = body.current; if (!el) return null;
    const b = el.getBoundingClientRect();
    const x = clientX - b.left, y = clientY - b.top;
    if (x < 0 || y < 0) return null;
    const yy = y < frozenH ? y : y + el.scrollTop, xx = x < fcW ? x : x + el.scrollLeft;
    let c = 0; while (c < ncols - 1 && lefts[c + 1] <= xx) c++;
    return { r: rowAt(idxAtY(yy)), c };
  };
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    setCtx(null); setDd(null);
    {   // while a formula is being typed, clicking a cell puts its address into the formula (shift-click makes a range)
      const ed = editRef.current;
      if (ed && ed.text.startsWith('=')) {
        const cp = editor.current?.selectionStart ?? ed.text.length, before = ed.text.slice(0, cp), sp = refSpan.current;
        const afterOp = /[=(,+\-*/&<>^;]\s*$/.test(before), replacing = !!sp && cp === sp.end && !afterOp;
        const q = cellAt(e.clientX, e.clientY);
        if (q && (afterOp || replacing)) {
          e.preventDefault();
          const start = replacing ? sp!.start : cp, first = replacing && e.shiftKey ? sp!.first : addr(q.r, q.c);
          const piece = replacing && e.shiftKey ? `${first}:${addr(q.r, q.c)}` : addr(q.r, q.c);
          const nt = ed.text.slice(0, start) + piece + ed.text.slice(replacing ? sp!.end : cp), np = start + piece.length;
          refSpan.current = { start, end: np, first }; setEdit({ ...ed, text: nt }); setCaret(np);
          setTimeout(() => { const i = editor.current; if (i) { i.focus(); i.setSelectionRange(np, np); } }, 0);
          return;
        }
      }
    }
    if (edit) commitEdit('stay');
    let p = cellAt(e.clientX, e.clientY); if (!p) return;
    const mg0 = mergeOf.get(cellKey(p.r, p.c));
    if (mg0 && !e.shiftKey) { p = { r: mg0.a.r1, c: mg0.a.c1 }; setSel({ r: mg0.a.r1, c: mg0.a.c1, r2: mg0.a.r2, c2: mg0.a.c2 }); dragging.current = false; wrap.current?.focus(); const pt0 = painterRef.current; if (pt0) setTimeout(() => { applyPainter(pt0); setPainter(null); }, 0); return; }
    const v = getValid(ydoc, tabId, p.r, p.c);
    if (filtersOn && p.r === 0) {   // the little ▾ at the right of a header cell opens its filter
      const rect = body.current!.getBoundingClientRect(); const cx = (p.c < fc ? lefts[p.c + 1] : lefts[p.c + 1] - scroll.left) + rect.left;
      if (e.clientX > cx - 22) { setFilterMenu({ c: p.c, q: '' }); setSel({ r: p.r, c: p.c, r2: p.r, c2: p.c }); wrap.current?.focus(); return; }
    }
    if (v?.t === 'check' && !e.shiftKey) { toggleCheck(p.r, p.c); setSel({ r: p.r, c: p.c, r2: p.r, c2: p.c }); wrap.current?.focus(); return; }
    if (v?.t === 'list' && !e.shiftKey && sel.r === p.r && sel.c === p.c && sel.r2 === p.r && sel.c2 === p.c) { setDd({ r: p.r, c: p.c }); return; }
    if ((e.metaKey || e.ctrlKey) && LINK.test(shown(p.r, p.c))) { const t = shown(p.r, p.c); window.open(t.includes('@') && !/^https?:/.test(t) ? `mailto:${t}` : t, '_blank', 'noopener'); return; }
    if (e.shiftKey) setSel(s => ({ ...s, r2: p.r, c2: p.c })); else setSel({ r: p.r, c: p.c, r2: p.r, c2: p.c });
    dragging.current = true; wrap.current?.focus();
    const up = () => { dragging.current = false; window.removeEventListener('mouseup', up); const pt = painterRef.current; if (pt) setTimeout(() => { applyPainter(pt); setPainter(null); }, 0); };
    window.addEventListener('mouseup', up);
  };
  const onMouseMove = (e: React.MouseEvent) => { if (!dragging.current) return; const p = cellAt(e.clientX, e.clientY); if (p) setSel(s => (s.r2 === p.r && s.c2 === p.c ? s : { ...s, r2: p.r, c2: p.c })); };
  const onDouble = (e: React.MouseEvent) => { const p = cellAt(e.clientX, e.clientY); if (p && getValid(ydoc, tabId, p.r, p.c)?.t !== 'check') startEdit(p.r, p.c); };
  const onContext = (e: React.MouseEvent) => {
    e.preventDefault();
    const p = cellAt(e.clientX, e.clientY); if (!p) return;
    const inside = p.r >= R.r1 && p.r <= R.r2 && p.c >= R.c1 && p.c <= R.c2;
    if (!inside) setSel({ r: p.r, c: p.c, r2: p.r, c2: p.c });
    setCtx({ x: e.clientX, y: e.clientY, r: p.r, c: p.c });
  };

  const beginFill = (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    const src = { ...R };
    const move = (ev: MouseEvent) => { const p = cellAt(ev.clientX, ev.clientY); if (p) setFill(p); };
    const up = (ev: MouseEvent) => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); const p = cellAt(ev.clientX, ev.clientY); setFill(null); if (p && (p.r > src.r2 || p.r < src.r1 || p.c > src.c2 || p.c < src.c1)) autofill(src, p); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const open = editRef.current;
    if (open) {
      // The edit box is mounted but not focused yet (very fast typing): keep the keys instead of dropping them.
      if (e.key === 'Enter') { e.preventDefault(); commitEdit('down'); }
      else if (e.key === 'Tab') { e.preventDefault(); commitEdit('right'); }
      else if (e.key === 'Escape') { e.preventDefault(); setEdit(null); }
      else if (e.key === 'Backspace') { e.preventDefault(); setEdit({ ...open, text: open.text.slice(0, -1) }); }
      else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setEdit({ ...open, text: open.text + e.key }); }
      return;
    }
    const S = selRef.current;
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && S.r === S.r2) { e.preventDefault(); moveRowBy(S.r, e.key === 'ArrowUp' ? -1 : 1); return; }
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && S.c === S.c2 && S.r === 0 && S.r2 >= rows - 1) { e.preventDefault(); moveColBy(S.c, e.key === 'ArrowLeft' ? -1 : 1); return; }
    if (e.altKey && (e.key === '/' || e.code === 'Slash')) { e.preventDefault(); setPalette(true); return; }
    if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key.toLowerCase() === 'm' || e.code === 'KeyM')) { e.preventDefault(); onCommentAt({ tabId, r: selRef.current.r, c: selRef.current.c }); return; }
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'p') { e.preventDefault(); printTab(); return; }
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) undo.redo(); else undo.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); undo.redo(); return; }
    if (mod && k === 'b') { e.preventDefault(); toggleBold(); return; }
    if (mod && k === 'i') { e.preventDefault(); toggleFmt('i'); return; }
    if (mod && k === 'u') { e.preventDefault(); toggleFmt('u'); return; }
    if (mod && e.shiftKey && k === 'x') { e.preventDefault(); toggleFmt('s'); return; }
    if (mod && k === 'a') { e.preventDefault(); setSel({ r: 0, c: 0, r2: rows - 1, c2: ncols - 1 }); return; }
    if (mod && k === 'f') { e.preventDefault(); setFind(f => f ?? { q: '', rep: '', idx: 0, replace: false }); return; }
    if (mod && k === 'h') { e.preventDefault(); setFind(f => ({ q: f?.q ?? '', rep: f?.rep ?? '', idx: 0, replace: true })); return; }
    if (mod && k === 'd') { e.preventDefault(); fillDir('down'); return; }
    if (mod && k === 'r') { e.preventDefault(); fillDir('right'); return; }
    if (mod) return; // copy / cut / paste are handled by their own events
    const ext = e.shiftKey;
    const cr = ext ? S.r2 : S.r, cc = ext ? S.c2 : S.c;
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); moveTo(step(cr, 1), cc, ext); return;
      case 'ArrowUp': e.preventDefault(); moveTo(step(cr, -1), cc, ext); return;
      case 'ArrowLeft': e.preventDefault(); moveTo(cr, stepCol(cc, -1), ext); return;
      case 'ArrowRight': e.preventDefault(); moveTo(cr, stepCol(cc, 1), ext); return;
      case 'Tab': e.preventDefault(); moveTo(S.r, stepCol(S.c, e.shiftKey ? -1 : 1)); return;
      case 'Enter': e.preventDefault(); startEdit(S.r, S.c); return;
      case 'F2': e.preventDefault(); startEdit(S.r, S.c); return;
      case ' ': if (getValid(ydoc, tabId, S.r, S.c)?.t === 'check') { e.preventDefault(); toggleCheck(S.r, S.c); return; } break;
      case 'Delete': case 'Backspace': e.preventDefault(); clearRange(); return;
      case 'Home': e.preventDefault(); moveTo(S.r, 0); return;
      case 'PageDown': e.preventDefault(); moveTo(step(S.r, 20), S.c); return;
      case 'PageUp': e.preventDefault(); moveTo(step(S.r, -20), S.c); return;
      case 'Escape': setSel(s => ({ ...s, r2: s.r, c2: s.c })); setFind(null); setCtx(null); return;
    }
    if (e.key.length === 1 && !e.altKey) { e.preventDefault(); startEdit(S.r, S.c, e.key); }
  };

  // ── drawing ──
  const bold = tab ? tBold(tab.map) : null;
  const firstI = Math.max(Math.min(frozen, nRows), idxAtY(scroll.top) - 2);
  const lastI = Math.min(nRows - 1, idxAtY(scroll.top + box.h) + 2);
  const visI = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
  let c0 = 0; while (c0 < ncols - 1 && lefts[c0 + 1] < scroll.left) c0++;
  let c1 = c0; while (c1 < ncols - 1 && lefts[c1] < scroll.left + box.w) c1++;
  const bodyCols = visI(Math.max(c0, fc), c1).filter(c => widths[c] > 0);
  const frozenCols = visI(0, fc - 1).filter(c => widths[c] > 0);
  const curMatch = find && matches.length ? matches[find.idx % matches.length] : null;

  const BD = '1px solid #374151';
  const paint = (i: number, c: number) => {
    const r = rowAt(i);
    const key = cellKey(r, c);
    const mg = mergeOf.get(key);
    if (mg && !mg.anchor) return null;                          // covered by a merged cell
    const f = fmtOf(r, c), v = evaluator.value(null, r, c);
    const valid = getValid(ydoc, tabId, r, c) as ValidRule | undefined;
    const note = notesMap(ydoc).get(mkey(tabId, r, c));
    const isCheck = valid?.t === 'check';
    const text = isCheck ? (v === true ? '☑' : '☐') : formatVal(v, f);
    const spark = typeof v === 'string' && v.startsWith('\u0001spark:') ? v.slice(7).split(':') : null;
    const rich = !!f.rt && !spark && typeof v === 'string' && !raw(r, c).startsWith('=');
    const locked = !!lockAt(r, c) && !canEditCell(r, c);
    const badEntry = !!valid && valid.t !== 'check' && v !== null && v !== '' && !!checkValid(valid, typeof v === 'string' ? v : String(v), choicesOf(valid));
    let cbg: string | undefined, cfg: string | undefined, cb = false;
    for (const rule of rules) if (r >= rule.r1 && r <= rule.r2 && c >= rule.c1 && c <= rule.c2 && condMatch(v, rule.op as CondOp, rule.val)) { cbg = rule.bg ?? cbg; cfg = rule.fg ?? cfg; cb = cb || !!rule.b; }
    const inSel = r >= R.r1 && r <= R.r2 && c >= R.c1 && c <= R.c2 && !(r === sel.r && c === sel.c);
    const isNum = typeof v === 'number' && f.nf !== 'text';
    const al = f.al ?? (isCheck ? 'c' : isNum || (f.nf === 'date' && typeof v === 'number') ? 'r' : 'l');
    const link = !isCheck && typeof v === 'string' && LINK.test(v);
    const hit = matchSet.has(key);
    const isHdr = filtersOn && r === 0;
    const bgc = hit ? (curMatch && curMatch.r === r && curMatch.c === c ? '#ffd966' : '#fff2a8') : cbg ?? f.bg ?? (r < frozen ? 'var(--k-f9fafb)' : bandOn && r >= hdrRows && i % 2 === 0 ? 'var(--k-f9fafb)' : 'var(--k-fff)');
    const width = mg ? lefts[mg.a.c2 + 1] - lefts[mg.a.c1] : widths[c];
    const height = mg ? Math.max(heights[i], tops[Math.min(nRows, Math.max(i, idxOf(mg.a.r2) < 0 ? i : idxOf(mg.a.r2)) + 1)] - tops[i]) : heights[i];
    const bd = f.bd ?? '';
    const wrap_ = !!f.wr;
    return (
      <div key={key} title={note ? (JSON.parse(note) as NoteInfo).t : undefined} style={{
        position: 'absolute', top: tops[i], left: lefts[c], width, height, boxSizing: 'border-box', padding: wrap_ ? '4px 6px' : '0 6px', lineHeight: wrap_ ? `${Math.max(17, Math.round((f.fs ?? 13) * 1.3)) * Z}px` : (f.fs ?? 13) > 13 ? `${Math.max(14, height - 1)}px` : `${Math.max(14, Math.min(height, ROW_H * Z) - 1)}px`, fontSize: (f.fs ?? 13) * Z, fontFamily: fontCss(f.ff), ...vaStyle(f, wrap_, height, Z),
        overflow: 'hidden', whiteSpace: wrap_ ? 'pre-wrap' : 'nowrap', wordBreak: wrap_ ? 'break-word' : undefined, textOverflow: wrap_ ? 'clip' : 'ellipsis', textAlign: al === 'r' ? 'right' : al === 'c' ? 'center' : 'left',
        fontWeight: bold?.get(key) || cb || r < frozen ? 700 : 400, fontStyle: f.i ? 'italic' : undefined, textDecoration: [f.u || link ? 'underline' : '', f.s ? 'line-through' : ''].filter(Boolean).join(' ') || undefined,
        color: v instanceof SheetError ? 'var(--k-dc2626)' : link ? '#1a56db' : cfg ?? f.fg ?? 'var(--k-1a1a1a)', cursor: link ? 'pointer' : undefined,
        borderRight: bd.includes('r') ? BD : '1px solid var(--k-e5e7eb)', borderBottom: bd.includes('b') ? BD : '1px solid var(--k-e5e7eb)', borderTop: bd.includes('t') ? BD : undefined, borderLeft: bd.includes('l') ? BD : undefined, background: bgc,
        backgroundImage: inSel ? 'linear-gradient(rgba(201,146,44,.16),rgba(201,146,44,.16))' : locked ? 'repeating-linear-gradient(135deg, rgba(0,0,0,.045) 0 4px, transparent 4px 8px)' : undefined, paddingRight: isHdr ? 22 : 6,
      }}>
        {spark ? <SparkSvg kind={spark[0]} nums={spark[1] ? spark[1].split(',').map(Number) : []} w={width - 8} h={Math.max(10, height - 6)} /> : rich ? parseRich(String(v)).map((run, k) => <span key={k} style={{ fontWeight: run.b ? 700 : undefined, fontStyle: run.i ? 'italic' : undefined, textDecoration: [run.u ? 'underline' : '', run.s ? 'line-through' : ''].filter(Boolean).join(' ') || undefined, color: run.c }}>{run.t}</span>) : text}
        {badEntry && <span title="This doesn't match the rule for this cell" style={{ position: 'absolute', top: 0, left: 0, width: 0, height: 0, borderRight: '7px solid transparent', borderTop: '7px solid #f59e0b' }} />}
        {note && <span style={{ position: 'absolute', top: 0, right: 0, width: 0, height: 0, borderLeft: '7px solid transparent', borderTop: '7px solid #dc2626' }} />}
        {(cellComments.get(mkey(tabId, r, c)) ?? 0) > 0 && <span title={`${cellComments.get(mkey(tabId, r, c))} open comment${cellComments.get(mkey(tabId, r, c)) === 1 ? '' : 's'} — click to read`} onMouseDown={e => { e.stopPropagation(); e.preventDefault(); onCommentAt({ tabId, r, c }); }} style={{ position: 'absolute', top: 1, right: 1, width: 10, height: 10, borderRadius: '50%', background: '#c9922c', border: '1.5px solid #fff', boxSizing: 'border-box', cursor: 'pointer', zIndex: 2 }} />}
        {isHdr && <span style={{ position: 'absolute', right: 4, top: 0, fontSize: 10, color: (filters[c]?.length ?? 0) || condFilters[c] ? '#a06a12' : 'var(--k-9ca3af)', fontWeight: 400 }}>{(filters[c]?.length ?? 0) || condFilters[c] ? '◆' : '▾'}</span>}
      </div>
    );
  };

  const sx = (c: number) => (c < fc ? lefts[c] : lefts[c] - scroll.left);
  const sy = (i: number) => (i < frozen ? tops[i] : tops[i] - scroll.top);
  const iA = Math.max(0, idxOf(R.r1)), iB = Math.max(0, idxOf(R.r2));
  const selBox = { top: sy(Math.min(iA, iB)), left: sx(R.c1), width: lefts[R.c2 + 1] - lefts[R.c1], height: tops[Math.max(iA, iB) + 1] - tops[Math.min(iA, iB)] };
  const act = { top: sy(Math.max(0, idxOf(sel.r))), left: sx(sel.c), w: widths[sel.c] ?? DEF_W };
  const peerBoxes = peers.filter(p => p.cell && p.cell.tab === tabId).map((p, i) => {
    const { r, c } = p.cell!; if (r >= rows || c >= ncols || idxOf(r) < 0) return null;
    return <div key={i} style={{ position: 'absolute', top: sy(idxOf(r)), left: sx(c), width: widths[c], height: heights[idxOf(r)], border: `2px solid ${p.color}`, boxSizing: 'border-box', pointerEvents: 'none', zIndex: 3 }}>
      <span style={{ position: 'absolute', top: -15, left: -2, background: p.color, color: '#fff', fontSize: 10, padding: '0 4px', borderRadius: 3, whiteSpace: 'nowrap' }}>{p.name}</span>
    </div>;
  });

  const beginResize = (c: number, e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, startW = widths[c]; if (!tab) return;
    const move = (ev: MouseEvent) => { const w = Math.max(MIN_W, Math.round((startW + ev.clientX - startX) / Z)); tx(() => tCols(tab.map).set(String(c), w)); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  const beginRowResize = (r: number, e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    const startY = e.clientY, startH = heights[Math.max(0, idxOf(r))];
    const move = (ev: MouseEvent) => { const h = Math.max(18, Math.min(400, Math.round((startH + ev.clientY - startY) / Z))); tx(() => extMap(ydoc).set(`${tabId}|rh|${r}`, String(h))); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  // ── moving rows: the ▲ ▼ beside a row's number (only under the pointer), dragging the number, the right-click menu, or Alt+↑ / Alt+↓ ──
  const movable = (r: number) => !!tab && !isPivot && r >= frozen && canEditCell(r, 0);
  const moveRowTo = (from: number, to: number) => {
    if (!tab || from === to || !movable(from)) return;
    const i = idxOf(from), j0 = idxOf(to); if (i < 0 || j0 < 0) return;
    const j = Math.max(Math.min(frozen, nRows - 1), j0);              // never into the frozen header rows
    const dir = j > i ? 1 : -1; const steps = Math.min(400, Math.abs(j - i)); if (!steps) return;
    // a block merged over several rows would be torn apart by moving a row into, out of or within it
    const tall = merges.filter(m => m.tab === tabId && m.r2 > m.r1);
    if (tall.length && order.slice(Math.min(i, i + dir * steps), Math.max(i, i + dir * steps) + 1).some(r => tall.some(m => r >= m.r1 && r <= m.r2))) { onToast('That move would split a block merged over several rows — unmerge it first'); return; }
    let done = 0;
    tx(() => { for (let k = 0; k < steps; k++) { const a = order[i + dir * k], b = order[i + dir * (k + 1)]; if (!canEditCell(b, 0)) break; swapRows(ydoc, tab, tabs, a, b); onSwapComments(tabId, 'row', a, b); done++; } });
    if (done) { const dest = order[i + dir * done]; const next = { r: dest, c: selRef.current.c, r2: dest, c2: selRef.current.c2 }; selRef.current = next; setSel(next); }
  };
  const moveRowBy = (r: number, dir: -1 | 1) => { const j = idxOf(r) + dir; if (j >= 0 && j < nRows) moveRowTo(r, order[j]); };
  const lastUsedRow = () => { let m = 0; if (tab) tCells(tab.map).forEach((v, k) => { if (v !== '') m = Math.max(m, parseKey(k)[0]); }); return m; };
  const beginRowDrag = (r: number, e: React.MouseEvent) => {
    if (e.button !== 0 || !movable(r)) return;
    const startY = e.clientY; let dragging = false; let to = r;
    const rowAtClientY = (cy: number) => { const el = body.current; if (!el) return r; const y = cy - el.getBoundingClientRect().top; return rowAt(idxAtY(y < frozenH ? y : y + el.scrollTop)); };
    const move = (ev: MouseEvent) => { if (!dragging && Math.abs(ev.clientY - startY) < 5) return; dragging = true; to = rowAtClientY(ev.clientY); setRowDrag({ from: r, to }); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); if (dragging) { suppressClick.current = true; setTimeout(() => { suppressClick.current = false; }, 0); setRowDrag(null); moveRowTo(r, to); } };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  const feedCols = Number(tab?.map.get('feedCols') ?? 0);    // on a live-feed tab: how many columns the CRM fills (the rest are the team's own)
  const movableCol = (c: number) => !!tab && !isPivot && canEditCell(Math.max(frozen, 0), c);
  const moveColTo = (from: number, to0: number) => {
    if (!tab || from === to0 || !movableCol(from)) return;
    let to = Math.max(0, Math.min(ncols - 1, to0));
    if (feedCols) { if (from < feedCols) to = Math.min(to, feedCols - 1); else to = Math.max(to, feedCols); }   // CRM columns and the team's columns stay apart
    if (to === from) { onToast('The CRM’s columns and your own columns can’t be mixed — move it within its own side'); return; }
    const dir = to > from ? 1 : -1; const steps = Math.abs(to - from);
    tx(() => { for (let k = 0; k < steps; k++) { swapCols(ydoc, tab, tabs, from + dir * k, from + dir * (k + 1)); onSwapComments(tabId, 'col', from + dir * k, from + dir * (k + 1)); } });
    const next = { r: selRef.current.r, c: to, r2: selRef.current.r2, c2: to }; selRef.current = next; setSel(next);
  };
  const moveColBy = (c: number, dir: -1 | 1) => { let n = c + dir; while (n > 0 && n < ncols - 1 && !widths[n]) n += dir; moveColTo(c, n); };
  const beginColDrag = (c: number, e: React.MouseEvent) => {
    if (e.button !== 0 || !movableCol(c)) return;
    const startX = e.clientX; let dragging = false; let to = c;
    const colAtClientX = (cx: number) => { const el = body.current; if (!el) return c; const x = cx - el.getBoundingClientRect().left; const xx = x < fcW ? x : x + el.scrollLeft; let k = 0; while (k < ncols - 1 && lefts[k + 1] <= xx) k++; return k; };
    const move = (ev: MouseEvent) => { if (!dragging && Math.abs(ev.clientX - startX) < 5) return; dragging = true; to = colAtClientX(ev.clientX); setColDrag({ from: c, to }); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); if (dragging) { suppressClick.current = true; setTimeout(() => { suppressClick.current = false; }, 0); setColDrag(null); moveColTo(c, to); } };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  };
  const autoFit = (c: number) => { if (!tab) return; let m = colName(c).length; for (let r = 0; r < Math.min(rows, 400); r++) m = Math.max(m, shown(r, c).length); tx(() => tCols(tab.map).set(String(c), Math.max(MIN_W, Math.min(520, Math.round(m * 7.4 + 22))))); };

  const activeRaw = edit ? edit.text : bar ?? raw(sel.r, sel.c);
  // formula help: function names as you type, the arguments of the function you are inside, and the cells the formula points at
  const typing = edit ? edit.text : bar;
  const fctx = typing !== null && typing.startsWith('=') ? formulaContext(typing, Math.min(caret, typing.length)) : null;
  const sugs = fctx?.prefix && !acOff ? FUNCTION_DOCS.filter(f => f.name.startsWith(fctx.prefix!.toUpperCase()) && f.name !== fctx.prefix!.toUpperCase()).slice(0, 8) : [];
  const hintDoc = fctx?.fn ? FUNCTION_DOCS.find(f => f.name === fctx.fn!.toUpperCase()) : undefined;
  const anchorEl = edit ? editor.current : bar !== null ? barRef.current : null;
  const acceptSug = (name: string) => {
    const t = typing ?? '', cp = Math.min(caret, t.length), pre = fctx?.prefix ?? '';
    const nt = t.slice(0, cp - pre.length) + name + '(' + t.slice(cp), np = cp - pre.length + name.length + 1;
    if (edit) setEdit({ ...edit, text: nt }); else setBar(nt);
    setCaret(np); setAcIdx(-1);
    setTimeout(() => { const el = edit ? editor.current : barRef.current; if (el) { el.focus(); el.setSelectionRange(np, np); } }, 0);
  };
  /** Keys for the suggestion list; true when the key was used. */
  const sugKey = (e: React.KeyboardEvent) => {
    if (!sugs.length) return false;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAcIdx(i => Math.min(sugs.length - 1, i + 1)); return true; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAcIdx(i => Math.max(-1, i - 1)); return true; }
    if (e.key === 'Tab' || (e.key === 'Enter' && acIdx >= 0)) { e.preventDefault(); acceptSug(sugs[Math.max(0, acIdx)].name); return true; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setAcOff(true); return true; }
    return false;
  };
  const RCOL = ['#2563eb', '#16a34a', '#db2777', '#7c3aed', '#ea580c', '#0891b2'];
  const refBoxes = (typing && typing.startsWith('=') ? refsIn(typing) : []).map((b, i) => {
    const i1 = idxOf(b.r1), i2 = idxOf(b.r2); if (i1 < 0 || i2 < 0 || b.c1 >= ncols) return null;
    return <div key={i} style={{ position: 'absolute', top: sy(i1), left: sx(b.c1), width: lefts[Math.min(b.c2, ncols - 1) + 1] - lefts[b.c1], height: tops[i2 + 1] - tops[i1], border: `2px solid ${RCOL[i % RCOL.length]}`, background: `${RCOL[i % RCOL.length]}14`, boxSizing: 'border-box', pointerEvents: 'none', zIndex: 5 }} />;
  });
  const hasFeed = tab ? !!tab.map.get('feed') : false;
  const tb: React.CSSProperties = { ...btnStyle(isMobile), height: isMobile ? 36 : 28, padding: '0 9px', fontSize: 13, minWidth: 30 };
  const on = (b: boolean): React.CSSProperties => ({ ...tb, background: b ? 'var(--k-fdf6e9)' : tb.background, color: b ? '#a06a12' : tb.color });
  const sep = <span style={{ width: 1, height: 20, background: 'var(--k-e5e7eb)', margin: '0 3px', flexShrink: 0 }} />;
  const selValid = getValid(ydoc, tabId, sel.r, sel.c);
  const selNote = getNote(ydoc, tabId, sel.r, sel.c);
  // "Send rows to the CRM": the selected rows, or the one row you are on, or (from the header row) every filled row below it.
  const openSendToCrm = () => {
    const a = Math.min(R.r1, R.r2), b = Math.min(Math.max(R.r1, R.r2), rows - 1);
    let list: number[] = [];
    if (b > a) for (let r = Math.max(1, a); r <= b; r++) list.push(r);
    else if (a > 0) list = [a];
    else for (let r = 1; r < rows; r++) { let any = false; for (let c = 0; c < ncols && !any; c++) if (shown(r, c).trim()) any = true; if (any) list.push(r); }
    if (!list.length) { onToast('Put the headings in row 1 and select the rows to send'); return; }
    setCrmRows(list);
  };

  const stats = (() => {
    if (R.r1 === R.r2 && R.c1 === R.c2) return null;
    let n = 0, sum = 0, count = 0; let seen = 0;
    for (let r = R.r1; r <= Math.min(R.r2, rows - 1) && seen < 20000; r++) for (let c = R.c1; c <= R.c2 && seen < 20000; c++) { seen++; const v = evaluator.value(null, r, c); if (v !== null && v !== '') { count++; if (typeof v === 'number') { n++; sum += v; } } }
    return { n, sum, count };
  })();
  const stepFont = (dir: 1 | -1) => {
    const now = ptOfPx(cur.fs ?? 13); let i = PT_SIZES.findIndex(n => n >= now); if (i < 0) i = PT_SIZES.length - 1;
    const j = Math.max(0, Math.min(PT_SIZES.length - 1, dir > 0 ? (PT_SIZES[i] === now ? i + 1 : i) : i - 1));
    applyFmt({ fs: pxOfPt(PT_SIZES[j]) });
  };
  const commands: Command[] = tab ? [
    { group: 'Edit', label: 'Undo', hint: 'Ctrl+Z', run: () => undo.undo() }, { group: 'Edit', label: 'Redo', hint: 'Ctrl+Y', run: () => undo.redo() },
    { group: 'Edit', label: 'Find and replace', hint: 'Ctrl+F', run: () => setFind({ q: '', rep: '', idx: 0, replace: false }) },
    { group: 'Edit', label: 'Fill down', hint: 'Ctrl+D', run: () => fillDir('down') }, { group: 'Edit', label: 'Fill right', hint: 'Ctrl+R', run: () => fillDir('right') },
    { group: 'Edit', label: 'Clear contents', hint: 'Delete', run: clearRange }, { group: 'Edit', label: 'Clear formatting', run: clearFormat },
    { group: 'Edit', label: 'Move row up', hint: 'Alt+↑', run: () => moveRowBy(R.r1, -1) }, { group: 'Edit', label: 'Move row down', hint: 'Alt+↓', run: () => moveRowBy(R.r1, 1) },
    { group: 'Edit', label: 'Move column left', hint: 'Alt+←', run: () => moveColBy(R.c1, -1) }, { group: 'Edit', label: 'Move column right', hint: 'Alt+→', run: () => moveColBy(R.c1, 1) },
    { group: 'View', label: 'Freeze first row', run: () => tx(() => tab.map.set('frozen', 1)) }, { group: 'View', label: 'Unfreeze rows', run: () => tx(() => tab.map.set('frozen', 0)) },
    { group: 'View', label: 'Freeze first column', run: () => tx(() => tab.map.set('frozenCols', 1)) }, { group: 'View', label: 'Unfreeze columns', run: () => tx(() => tab.map.set('frozenCols', 0)) },
    ...[0.5, 0.75, 1, 1.25, 1.5, 2].map(z => ({ group: 'View', label: `Zoom ${Math.round(z * 100)}%`, run: () => setZoom(z) })),
    { group: 'View', label: 'Turn the filter on or off', run: () => { setFiltersOn(o => !o); setFilters({}); setCondFilters({}); } }, { group: 'View', label: 'Alternating row colors', run: toggleBand },
    { group: 'View', label: 'Hide the selected rows', run: () => hide('row') }, { group: 'View', label: 'Hide the selected columns', run: () => hide('col') }, { group: 'View', label: 'Show hidden rows and columns', run: unhideAll },
    { group: 'Insert', label: 'Row above', run: () => insertMany('row', R.r1, R.r2 - R.r1 + 1) }, { group: 'Insert', label: 'Row below', run: () => insertMany('row', R.r2 + 1, R.r2 - R.r1 + 1) },
    { group: 'Insert', label: 'Column left', run: () => insertMany('col', R.c1, R.c2 - R.c1 + 1) }, { group: 'Insert', label: 'Column right', run: () => insertMany('col', R.c2 + 1, R.c2 - R.c1 + 1) },
    { group: 'Insert', label: 'Chart', run: () => { setChartEdit(null); setDlg('chart'); } }, { group: 'Insert', label: 'Pivot table', run: () => setPivotDlg({}) },
    { group: 'Insert', label: 'Dropdown or checkbox', run: () => setDlg('valid') }, { group: 'Insert', label: 'Comment', run: () => onCommentAt({ tabId, r: sel.r, c: sel.c }) }, { group: 'Insert', label: 'Note', run: () => setDlg('note') }, { group: 'Insert', label: 'Data from another spreadsheet', run: () => setImportDlg(true) },
    { group: 'Insert', label: 'New tab', run: addTab }, { group: 'Insert', label: 'Delete the selected rows', run: () => deleteMany('row', R.r1, R.r2) }, { group: 'Insert', label: 'Delete the selected columns', run: () => deleteMany('col', R.c1, R.c2) },
    { group: 'Format', label: 'Bold', hint: 'Ctrl+B', run: toggleBold }, { group: 'Format', label: 'Italic', hint: 'Ctrl+I', run: () => toggleFmt('i') }, { group: 'Format', label: 'Underline', hint: 'Ctrl+U', run: () => toggleFmt('u') }, { group: 'Format', label: 'Strikethrough', run: () => toggleFmt('s') },
    { group: 'Format', label: 'Wrap text', run: toggleWrap }, { group: 'Format', label: 'Merge or unmerge cells', run: toggleMerge }, { group: 'Format', label: 'Bigger text', run: () => stepFont(1) }, { group: 'Format', label: 'Smaller text', run: () => stepFont(-1) },
    ...FONT_FAMILIES.map(([name]) => ({ group: 'Format', label: `Font: ${name}`, run: () => applyFmt({ ff: name === 'Default' ? null : name }) })),
    { group: 'Format', label: 'All borders', run: () => setBorders('all') }, { group: 'Format', label: 'Outer border', run: () => setBorders('outer') }, { group: 'Format', label: 'No borders', run: () => setBorders('none') },
    { group: 'Format', label: 'Number format: Currency', run: () => applyFmt({ nf: 'cur', dp: null }) }, { group: 'Format', label: 'Number format: Percent', run: () => applyFmt({ nf: 'pct', dp: null }) }, { group: 'Format', label: 'Number format: Number', run: () => applyFmt({ nf: 'num', dp: null }) },
    { group: 'Format', label: 'Number format: Date', run: () => applyFmt({ nf: 'date', dp: null }) }, { group: 'Format', label: 'Number format: Automatic', run: () => applyFmt({ nf: null, dp: null }) },
    { group: 'Format', label: 'Align left', run: () => applyFmt({ al: 'l' }) }, { group: 'Format', label: 'Align center', run: () => applyFmt({ al: 'c' }) }, { group: 'Format', label: 'Align right', run: () => applyFmt({ al: 'r' }) },
    { group: 'Format', label: 'Align top', run: () => applyFmt({ va: 't' }) }, { group: 'Format', label: 'Align middle', run: () => applyFmt({ va: null }) }, { group: 'Format', label: 'Align bottom', run: () => applyFmt({ va: 'b' }) },
    { group: 'Format', label: 'Conditional formatting', run: () => setDlg('cond') },
    { group: 'Data', label: 'Sort the sheet A → Z by this column', run: () => sortBy(sel.c, 1) }, { group: 'Data', label: 'Sort the sheet Z → A by this column', run: () => sortBy(sel.c, -1) },
    { group: 'Data', label: 'Send rows to the CRM (contacts + call tasks)', run: openSendToCrm },
    { group: 'Data', label: 'Data validation', run: () => setDlg('valid') }, { group: 'Data', label: 'Protect a range', run: () => setDlg('protect') },
    { group: 'Data', label: 'Trim extra spaces', run: trimSel }, { group: 'Data', label: 'Change to UPPERCASE', run: () => caseSel('upper') }, { group: 'Data', label: 'Change to lowercase', run: () => caseSel('lower') }, { group: 'Data', label: 'Capitalize Each Word', run: () => caseSel('proper') },
    { group: 'Data', label: 'Turn text into numbers', run: numbersSel }, { group: 'Data', label: 'Split text into columns', run: () => setCleanDlg('split') }, { group: 'Data', label: 'Highlight duplicate rows', run: highlightDuplicates }, { group: 'Data', label: 'Remove duplicate rows', run: () => setCleanDlg('dedupe') },
    ...(hasFeed ? [{ group: 'Data', label: 'Refresh from the CRM', run: () => void refreshFeed(false) }] : []),
    { group: 'File', label: 'Print or save as PDF', hint: 'Ctrl+P', run: printTab }, { group: 'File', label: 'Download as PDF', run: () => void downloadPdf() }, { group: 'File', label: 'Download as CSV', run: () => void download('csv') }, { group: 'File', label: 'Download as Excel', run: () => void download('xlsx') }, { group: 'File', label: 'Version history', run: onHistory },
    { group: 'Help', label: 'Keyboard shortcuts', run: () => setHelpDlg('keys') }, { group: 'Help', label: 'Function list', run: () => setHelpDlg('funcs') },
  ] : [];
  if (!tab) return <div style={{ padding: 28, color: 'var(--k-9ca3af)' }}>Opening…</div>;
  // one row number, used for the scrolling rows and for the pinned (frozen) rows above them
  // no arrows while a button is held: dragging a row, resizing one, or sweeping a selection across the numbers
  const hoverNum = (r: number, e: React.MouseEvent) => { const next = e.buttons ? null : r; if (hoverRow !== next) setHoverRow(next); };
  const rowNum = (i: number) => {
    const r = rowAt(i); const inS = r >= R.r1 && r <= R.r2;
    return (
      <div key={r} onMouseDown={e => beginRowDrag(r, e)} onMouseEnter={e => hoverNum(r, e)} onMouseMove={e => hoverNum(r, e)} onMouseLeave={() => setHoverRow(h => (h === r ? null : h))} onClick={e => { if (suppressClick.current) return; setSel(e.shiftKey ? { ...sel, r2: r } : { r, c: 0, r2: r, c2: ncols - 1 }); wrap.current?.focus(); }}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); if (!inS) setSel({ r, c: 0, r2: r, c2: ncols - 1 }); setCtx({ x: e.clientX, y: e.clientY, r, c: 0, head: 'row' }); }}
        style={{ position: 'absolute', top: tops[i], height: heights[i], width: NUM_W, lineHeight: `${Math.min(heights[i], ROW_H)}px`, textAlign: 'center', fontSize: 11.5, color: inS ? '#a06a12' : 'var(--k-9ca3af)', background: inS ? 'var(--k-fdf6e9)' : undefined, borderBottom: i === frozen - 1 ? '2px solid var(--k-d1d5db)' : '1px solid var(--k-d1d5db)', boxSizing: 'border-box', cursor: movable(r) ? 'grab' : 'pointer' }}>{r + 1}
        {canHover && hoverRow === r && movable(r) && ([-1, 1] as const).map(dir => {
          // moves on a full click (not on press), and leaves the middle of the cell for selecting the row
          const stuck = dir < 0 ? idxOf(r) <= Math.min(frozen, nRows - 1) : idxOf(r) >= nRows - 1;   // top of the movable rows, or the last row
          return (
            <button key={dir} type="button" tabIndex={-1} className="sx-rowmove" disabled={stuck} aria-label={dir < 0 ? 'Move row up' : 'Move row down'} title={dir < 0 ? 'Move row up' : 'Move row down'}
              onMouseDown={e => { e.stopPropagation(); e.preventDefault(); }} onClick={e => { e.stopPropagation(); moveRowBy(r, dir); wrap.current?.focus(); }}
              style={{ left: dir < 0 ? 2 : undefined, right: dir > 0 ? 2 : undefined, width: ARROW_W, height: Math.min(heights[i], ROW_H) - 4 }}>
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={dir < 0 ? 'M2.5 7.5 6 4l3.5 3.5' : 'M2.5 4.5 6 8l3.5-3.5'} /></svg>
            </button>
          );
        })}
        <span onMouseDown={e => beginRowResize(r, e)} onDoubleClick={e => { e.stopPropagation(); tx(() => extMap(ydoc).delete(`${tabId}|rh|${r}`)); }} title="Drag to change the row height, double-click to reset" style={{ position: 'absolute', left: 0, right: 0, bottom: -3, height: 7, cursor: 'row-resize', zIndex: 2 }} />
      </div>
    );
  };
  const menuBar = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 1, padding: isMobile ? '4px 8px 0' : 0, overflowX: 'auto', flexWrap: 'nowrap' }}>
      <Pop className="sx-mb" title="File" label="File">
        {close => (<>
          <Item hint="Ctrl+P" onClick={() => { printTab(); close(); }}>Print or save as PDF</Item>
          <Item onClick={() => { void downloadPdf(); close(); }}>Download as PDF</Item>
          <Divider />
          <Item onClick={() => { void download('csv'); close(); }}>Download this tab as CSV</Item>
          <Item onClick={() => { void download('xlsx'); close(); }}>Download as Excel (.xlsx)</Item>
          <Divider />
          <Item onClick={() => { onHistory(); close(); }}>Version history</Item>
        </>)}
      </Pop>
      <Pop className="sx-mb" title="Edit" label="Edit">
        {close => (<>
          <Item hint="Ctrl+Z" onClick={() => { undo.undo(); close(); }}>Undo</Item>
          <Item hint="Ctrl+Y" onClick={() => { undo.redo(); close(); }}>Redo</Item>
          <Divider />
          <Item hint="Ctrl+X" onClick={() => { const t = doCopy(true); void navigator.clipboard?.writeText(t).catch(() => {}); close(); }}>Cut</Item>
          <Item hint="Ctrl+C" onClick={() => { const t = doCopy(false); void navigator.clipboard?.writeText(t).catch(() => {}); close(); }}>Copy</Item>
          <Item hint="Ctrl+V" onClick={() => { close(); void navigator.clipboard?.readText().then(paste).catch(() => onToast('Use Ctrl+V to paste — the browser blocked reading the clipboard')); }}>Paste</Item>
          <Divider />
          <Item hint="Ctrl+F" onClick={() => { setFind({ q: '', rep: '', idx: 0, replace: false }); close(); }}>Find and replace</Item>
          <Item hint="Ctrl+D" onClick={() => { fillDir('down'); close(); }}>Fill down</Item>
          <Item hint="Ctrl+R" onClick={() => { fillDir('right'); close(); }}>Fill right</Item>
          <Divider />
          <MenuLabel>Move</MenuLabel>
          <Item hint="Alt+↑" disabled={!movable(R.r1) || R.r1 !== R.r2} onClick={() => { moveRowBy(R.r1, -1); close(); }}>Move row up</Item>
          <Item hint="Alt+↓" disabled={!movable(R.r1) || R.r1 !== R.r2} onClick={() => { moveRowBy(R.r1, 1); close(); }}>Move row down</Item>
          <Item hint="Alt+←" disabled={!movableCol(R.c1) || R.c1 !== R.c2} onClick={() => { moveColBy(R.c1, -1); close(); }}>Move column left</Item>
          <Item hint="Alt+→" disabled={!movableCol(R.c1) || R.c1 !== R.c2} onClick={() => { moveColBy(R.c1, 1); close(); }}>Move column right</Item>
          <Divider />
          <Item hint="Delete" onClick={() => { clearRange(); close(); }}>Clear contents</Item>
          <Item onClick={() => { clearFormat(); close(); }}>Clear formatting</Item>
        </>)}
      </Pop>
      <Pop className="sx-mb" title="View" label="View">
        {close => (<>
          <MenuLabel>Freeze</MenuLabel>
          <Item checked={frozen === 0} onClick={() => { tx(() => tab.map.set('frozen', 0)); close(); }}>No frozen rows</Item>
          <Item checked={frozen === 1} onClick={() => { tx(() => tab.map.set('frozen', 1)); close(); }}>1 row</Item>
          <Item checked={frozen === 2} onClick={() => { tx(() => tab.map.set('frozen', 2)); close(); }}>2 rows</Item>
          <Item onClick={() => { tx(() => tab.map.set('frozen', sel.r + 1)); close(); }}>Up to row {sel.r + 1}</Item>
          <Item checked={fc === 0} onClick={() => { tx(() => tab.map.set('frozenCols', 0)); close(); }}>No frozen columns</Item>
          <Item checked={fc === 1} onClick={() => { tx(() => tab.map.set('frozenCols', 1)); close(); }}>1 column</Item>
          <Item checked={fc === 2} onClick={() => { tx(() => tab.map.set('frozenCols', 2)); close(); }}>2 columns</Item>
          <Item onClick={() => { tx(() => tab.map.set('frozenCols', sel.c + 1)); close(); }}>Up to column {colName(sel.c)}</Item>
          <Divider />
          <Item checked={filtersOn} onClick={() => { setFiltersOn(o => !o); setFilters({}); setCondFilters({}); close(); }}>Filter</Item>
          <Item checked={bandOn} onClick={() => { toggleBand(); close(); }}>Alternating row colors</Item>
          <Divider />
          <Item onClick={() => { hide('row'); close(); }}>Hide row{R.r2 > R.r1 ? 's' : ''} {R.r1 + 1}{R.r2 > R.r1 ? `–${R.r2 + 1}` : ''}</Item>
          <Item onClick={() => { hide('col'); close(); }}>Hide column{R.c2 > R.c1 ? 's' : ''} {colName(R.c1)}{R.c2 > R.c1 ? `–${colName(R.c2)}` : ''}</Item>
          <Item disabled={!hiddenCount} onClick={() => { unhideAll(); close(); }}>Show hidden rows and columns{hiddenCount ? ` (${hiddenCount})` : ''}</Item>
          <Divider />
          <MenuLabel>Zoom</MenuLabel>
          {[0.5, 0.75, 0.9, 1, 1.25, 1.5, 2].map(z => <Item key={z} checked={z === Z} onClick={() => { setZoom(z); close(); }}>{Math.round(z * 100)}%</Item>)}
        </>)}
      </Pop>
      <Pop className="sx-mb" title="Insert" label="Insert">
        {close => (<>
          <Item onClick={() => { insertMany('row', R.r1, R.r2 - R.r1 + 1); close(); }}>Row above</Item>
          <Item onClick={() => { insertMany('row', R.r2 + 1, R.r2 - R.r1 + 1); close(); }}>Row below</Item>
          <Item onClick={() => { insertMany('col', R.c1, R.c2 - R.c1 + 1); close(); }}>Column left</Item>
          <Item onClick={() => { insertMany('col', R.c2 + 1, R.c2 - R.c1 + 1); close(); }}>Column right</Item>
          <Divider />
          <Item onClick={() => { setChartEdit(null); setDlg('chart'); close(); }}>Chart…</Item>
          <Item onClick={() => { setPivotDlg({}); close(); }}>Pivot table…</Item>
          <Item onClick={() => { setDlg('valid'); close(); }}>Dropdown or checkbox…</Item>
          <Item hint="Ctrl+Alt+M" onClick={() => { onCommentAt({ tabId, r: sel.r, c: sel.c }); close(); }}>Comment…</Item>
          <Item onClick={() => { setDlg('note'); close(); }}>{selNote ? 'Edit note…' : 'Note…'}</Item>
          <Item onClick={() => { if (tab && canEditCell(R.r1, R.c2 + 1)) setCell(R.r1, R.c2 + 1, `=SPARKLINE(${rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })})`); close(); }}>Mini chart (sparkline) in the next cell</Item>
          <Item onClick={() => { setImportDlg(true); close(); }}>Data from another spreadsheet…</Item>
          <Divider />
          <Item onClick={() => { addTab(); close(); }}>New tab</Item>
          <Divider />
          <Item danger onClick={() => { deleteMany('row', R.r1, R.r2); close(); }}>Delete row{R.r2 > R.r1 ? 's' : ''}</Item>
          <Item danger onClick={() => { deleteMany('col', R.c1, R.c2); close(); }}>Delete column{R.c2 > R.c1 ? 's' : ''}</Item>
        </>)}
      </Pop>
      <Pop className="sx-mb" title="Format" label="Format">
        {close => (<>
          <MenuLabel>Number</MenuLabel>
          {([[undefined, 'Automatic'], ['num', 'Number  1,234.56'], ['cur', 'Currency  $1,234.56'], ['pct', 'Percent  12%'], ['date', 'Date  10/14/2026'], ['text', 'Plain text']] as Array<[CellFmt['nf'], string]>).map(([nf, label]) => (
            <Item key={label} checked={(cur.nf ?? undefined) === nf} onClick={() => { applyFmt({ nf: nf ?? null, dp: null }); close(); }}>{label}</Item>
          ))}
          <Divider />
          <MenuLabel>Text</MenuLabel>
          <Item hint="Ctrl+B" checked={boldOn} onClick={() => { toggleBold(); close(); }}>Bold</Item>
          <Item hint="Ctrl+I" checked={!!cur.i} onClick={() => { toggleFmt('i'); close(); }}>Italic</Item>
          <Item hint="Ctrl+U" checked={!!cur.u} onClick={() => { toggleFmt('u'); close(); }}>Underline</Item>
          <Item hint="Ctrl+Shift+X" checked={!!cur.s} onClick={() => { toggleFmt('s'); close(); }}>Strikethrough</Item>
          <Divider />
          <MenuLabel>Alignment</MenuLabel>
          <Item checked={cur.al === 'l'} onClick={() => { applyFmt({ al: 'l' }); close(); }}>Left</Item>
          <Item checked={cur.al === 'c'} onClick={() => { applyFmt({ al: 'c' }); close(); }}>Center</Item>
          <Item checked={cur.al === 'r'} onClick={() => { applyFmt({ al: 'r' }); close(); }}>Right</Item>
          <Item checked={!!cur.wr} onClick={() => { toggleWrap(); close(); }}>Wrap text</Item>
          <Item onClick={() => { toggleMerge(); close(); }}>{merges.some(m => !(m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2)) ? 'Unmerge cells' : 'Merge cells'}</Item>
          <Divider />
          <MenuLabel>Borders</MenuLabel>
          <Item onClick={() => { setBorders('all'); close(); }}>All borders</Item>
          <Item onClick={() => { setBorders('outer'); close(); }}>Outer border</Item>
          <Item onClick={() => { setBorders('none'); close(); }}>No borders</Item>
          <Divider />
          <Item onClick={() => { setDlg('cond'); close(); }}>Conditional formatting…</Item>
          <Item checked={bandOn} onClick={() => { toggleBand(); close(); }}>Alternating row colors</Item>
          <Item onClick={() => { clearFormat(); close(); }}>Clear formatting</Item>
        </>)}
      </Pop>
      <Pop className="sx-mb" title="Data" label="Data">
        {close => (<>
          <Item onClick={() => { sortBy(sel.c, 1); close(); }}>Sort sheet by {colName(sel.c)}, A → Z</Item>
          <Item onClick={() => { sortBy(sel.c, -1); close(); }}>Sort sheet by {colName(sel.c)}, Z → A</Item>
          <Item checked={filtersOn} onClick={() => { setFiltersOn(o => !o); setFilters({}); setCondFilters({}); close(); }}>Filter</Item>
          <Divider />
          <Item onClick={() => { openSendToCrm(); close(); }}>Send rows to the CRM…</Item>
          <Item onClick={() => { setDlg('valid'); close(); }}>Data validation (dropdown, checkbox, rules)…</Item>
          <Item onClick={() => { setDlg('protect'); close(); }}>Protect range…{locks.length ? ` (${locks.length})` : ''}</Item>
          <Item onClick={() => { setPivotDlg({}); close(); }}>Pivot table…</Item>
          <Item onClick={() => { setImportDlg(true); close(); }}>Import from another spreadsheet…</Item>
          <Divider />
          <MenuLabel>Clean up (selected cells)</MenuLabel>
          <Item onClick={() => { trimSel(); close(); }}>Trim extra spaces</Item>
          <Item onClick={() => { caseSel('upper'); close(); }}>UPPERCASE</Item>
          <Item onClick={() => { caseSel('lower'); close(); }}>lowercase</Item>
          <Item onClick={() => { caseSel('proper'); close(); }}>Capitalize Each Word</Item>
          <Item onClick={() => { numbersSel(); close(); }}>Turn text into numbers ($1,200 → 1200)</Item>
          <Item onClick={() => { setCleanDlg('split'); close(); }}>Split text into columns…</Item>
          <Item onClick={() => { highlightDuplicates(); close(); }}>Highlight duplicate rows</Item>
          <Item onClick={() => { setCleanDlg('dedupe'); close(); }}>Remove duplicate rows…</Item>
          {hasFeed && <><Divider /><Item onClick={() => { void refreshFeed(false); close(); }}>Refresh from the CRM</Item></>}
          {hasFeed && !!(tab?.map.get('feedOrder') || tab?.map.get('feedColOrder')) && <Item onClick={() => { tx(() => { tab?.map.delete('feedOrder'); tab?.map.delete('feedColOrder'); }); void refreshFeed(false); close(); }}>Automatic row &amp; column order (undo my moves)</Item>}
        </>)}
      </Pop>
      <Pop className="sx-mb" title="Help" label="Help">
        {close => (<>
          <Item hint="Alt+/" onClick={() => { setPalette(true); close(); }}>Search the menus</Item>
          <Item onClick={() => { setHelpDlg('keys'); close(); }}>Keyboard shortcuts</Item>
          <Item onClick={() => { setHelpDlg('funcs'); close(); }}>Function list</Item>
        </>)}
      </Pop>
      <span style={{ flex: 1, minWidth: 8 }} />
      {hasFeed && <button type="button" className="sx-gold" disabled={refreshing} onClick={() => void refreshFeed(false)} title="Pull the latest from the CRM into the live columns"><Ico n="refresh" size={15} />{refreshing ? 'Refreshing…' : isMobile ? 'Refresh' : 'Refresh from CRM'}</button>}
      <Pop className="sx-btn" title="Zoom" label={<><Ico n="zoom" size={16} />{Math.round(Z * 100)}%</>} align="right">
        {close => (<>{[0.5, 0.75, 0.9, 1, 1.25, 1.5, 2].map(z => <Item key={z} checked={z === Z} onClick={() => { setZoom(z); close(); }}>{Math.round(z * 100)}%</Item>)}</>)}
      </Pop>
      <Pop className="sx-btn" title="Download" label={<Ico n="download" />} align="right">
        {close => (<><Item onClick={() => { void download('csv'); close(); }}>This tab as CSV</Item><Item onClick={() => { void download('xlsx'); close(); }}>Whole spreadsheet as Excel (.xlsx)</Item></>)}
      </Pop>
    </div>
  );
  return (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--k-fff)' }}>
      <style>{SHEET_CSS}</style>
      {/* menu bar: in the title row on a computer, its own row on a phone */}
      {isMobile ? menuBar : menuSlot && createPortal(menuBar, menuSlot)}
      {/* icon toolbar */}
      <OverflowRow style={{ padding: isMobile ? '3px 10px 5px' : '1px 10px', borderBottom: '1px solid var(--k-e5e7eb)' }}
        pin={isMobile ? ['Undo (Ctrl+Z)', 'Redo (Ctrl+Y)', 'Bold (Ctrl+B)', 'Italic (Ctrl+I)', 'Text color', 'Fill color', 'Horizontal align', 'Wrap text'] : undefined}>
        <TBtn title="Search the menus (Alt+/)" onClick={() => setPalette(true)}><Ico n="menus" /></TBtn>
        <TBtn title="Undo (Ctrl+Z)" onClick={() => undo.undo()}><Ico n="undo" /></TBtn>
        <TBtn title="Redo (Ctrl+Y)" onClick={() => undo.redo()}><Ico n="redo" /></TBtn>
        <TBtn title="Print or save as PDF (Ctrl+P)" onClick={printTab}><Ico n="print" /></TBtn>
        <TBtn title="Paint format: copy this cell's look, then select the cells to give it to" on={!!painter} onClick={() => (painter ? setPainter(null) : startPainter())}><Ico n="brush" /></TBtn>
        <TBtn title="Clear formatting" onClick={clearFormat}><Ico n="clear" /></TBtn>
        <TSep />
        <TBtn title={`Currency${cur.nf === 'cur' ? ' (click again to undo)' : ''}`} on={cur.nf === 'cur'} onClick={() => applyFmt({ nf: cur.nf === 'cur' ? null : 'cur', dp: null })}><Ico n="dollar" /></TBtn>
        <TBtn title={`Percent${cur.nf === 'pct' ? ' (click again to undo)' : ''}`} on={cur.nf === 'pct'} onClick={() => applyFmt({ nf: cur.nf === 'pct' ? null : 'pct', dp: null })}><Ico n="percent" /></TBtn>
        <TBtn title="Fewer decimal places" onClick={() => setDecimals(-1)}><Ico n="dec-" /></TBtn>
        <TBtn title="More decimal places" onClick={() => setDecimals(1)}><Ico n="dec+" /></TBtn>
        <Pop className="sx-btn" title="More number formats" label={<span style={{ minWidth: 52, textAlign: 'left' }}>{cur.nf === 'num' ? 'Number' : cur.nf === 'cur' ? 'Currency' : cur.nf === 'pct' ? 'Percent' : cur.nf === 'date' ? 'Date' : cur.nf === 'text' ? 'Text' : 'Auto'} ▾</span>}>
          {close => (<>
            {([[undefined, 'Automatic'], ['num', 'Number  1,234.56'], ['cur', 'Currency  $1,234.56'], ['pct', 'Percent  12%'], ['date', 'Date  10/14/2026'], ['text', 'Plain text']] as Array<[CellFmt['nf'], string]>).map(([nf, label]) => (
              <Item key={label} checked={(cur.nf ?? undefined) === nf} onClick={() => { applyFmt({ nf: nf ?? null, dp: null }); close(); }}>{label}</Item>
            ))}
          </>)}
        </Pop>
        <TSep />
        <Pop className="sx-btn" title="Font" label={<span style={{ minWidth: 62, textAlign: 'left', fontFamily: fontCss(cur.ff) }}>{cur.ff ?? 'Default'} ▾</span>}>
          {close => (<>{FONT_FAMILIES.map(([name, css]) => <Item key={name} checked={(cur.ff ?? 'Default') === name} onClick={() => { applyFmt({ ff: name === 'Default' ? null : name }); close(); }}><span style={{ fontFamily: css }}>{name}</span></Item>)}</>)}
        </Pop>
        <TBtn title="Smaller text" onClick={() => stepFont(-1)}>−</TBtn>
        <Pop className="sx-btn" title="Text size (points)" label={<span style={{ minWidth: 20 }}>{ptOfPx(cur.fs ?? 13)}</span>}>
          {close => (<>{PT_SIZES.map(n => <Item key={n} checked={ptOfPx(cur.fs ?? 13) === n} onClick={() => { applyFmt({ fs: pxOfPt(n) }); close(); }}>{n}{n === 10 ? ' (default)' : ''}</Item>)}</>)}
        </Pop>
        <TBtn title="Bigger text" onClick={() => stepFont(1)}>+</TBtn>
        <TSep />
        <TBtn title="Bold (Ctrl+B)" on={boldOn} onClick={toggleBold} style={{ fontWeight: 800 }}>B</TBtn>
        <TBtn title="Italic (Ctrl+I)" on={!!cur.i} onClick={() => toggleFmt('i')} style={{ fontStyle: 'italic', fontFamily: 'Georgia,serif' }}>I</TBtn>
        <TBtn title="Underline (Ctrl+U)" on={!!cur.u} onClick={() => toggleFmt('u')} style={{ textDecoration: 'underline' }}>U</TBtn>
        <TBtn title="Strikethrough (Ctrl+Shift+X)" on={!!cur.s} onClick={() => toggleFmt('s')} style={{ textDecoration: 'line-through' }}>S</TBtn>
        <Pop className="sx-btn" title="Text color" label={<span style={{ borderBottom: `3px solid ${cur.fg ?? '#1a1a1a'}`, lineHeight: 1, fontWeight: 700 }}>A</span>}>{close => <Palette onPick={c => { if (!wrapEditSel(`{${c}|`, '}')) applyFmt({ fg: c }); close(); }} onClear={() => { applyFmt({ fg: null }); close(); }} clearLabel="Default text color" />}</Pop>
        <Pop className="sx-btn" title="Fill color" label={<span style={{ display: 'inline-block', width: 15, height: 15, background: cur.bg ?? 'transparent', border: '1.5px solid #6b7280', borderRadius: 3 }} />}>{close => <Palette onPick={c => { applyFmt({ bg: c }); close(); }} onClear={() => { applyFmt({ bg: null }); close(); }} clearLabel="No fill" />}</Pop>
        <TSep />
        <Pop className="sx-btn" title="Horizontal align" label={<><Ico n={cur.al === 'c' ? 'center' : cur.al === 'r' ? 'right' : 'left'} />▾</>}>
          {close => (<>{([['l', 'Left'], ['c', 'Center'], ['r', 'Right']] as Array<['l' | 'c' | 'r', string]>).map(([a, l]) => <Item key={a} checked={cur.al === a} onClick={() => { applyFmt({ al: a }); close(); }}>{l}</Item>)}<Item onClick={() => { applyFmt({ al: null }); close(); }}>Automatic</Item></>)}
        </Pop>
        <Pop className="sx-btn" title="Vertical align" label={<><span style={{ display: 'inline-flex', flexDirection: 'column', justifyContent: cur.va === 't' ? 'flex-start' : cur.va === 'b' ? 'flex-end' : 'center', height: 15, width: 13, gap: 2 }} aria-hidden><i style={{ display: 'block', height: 2, background: 'currentColor', borderRadius: 1 }} /><i style={{ display: 'block', height: 2, width: 8, background: 'currentColor', borderRadius: 1 }} /></span>▾</>}>
          {close => (<>{([['t', 'Top'], ['m', 'Middle'], ['b', 'Bottom']] as Array<['t' | 'm' | 'b', string]>).map(([a, l]) => <Item key={a} checked={(cur.va ?? 'm') === a} onClick={() => { applyFmt({ va: a === 'm' ? null : a }); close(); }}>{l}</Item>)}</>)}
        </Pop>
        <TBtn title="Wrap text" on={!!cur.wr} onClick={toggleWrap}><Ico n="wrap" /></TBtn>
        <Pop className="sx-btn" title="Borders" label={<><Ico n="borders" />▾</>}>
          {close => (<>
            <Item onClick={() => { setBorders('all'); close(); }}>All borders</Item>
            <Item onClick={() => { setBorders('outer'); close(); }}>Outer border</Item>
            <Item onClick={() => { setBorders('top'); close(); }}>Top</Item>
            <Item onClick={() => { setBorders('bottom'); close(); }}>Bottom</Item>
            <Item onClick={() => { setBorders('left'); close(); }}>Left</Item>
            <Item onClick={() => { setBorders('right'); close(); }}>Right</Item>
            <Divider />
            <Item onClick={() => { setBorders('none'); close(); }}>No borders</Item>
          </>)}
        </Pop>
        <TBtn title="Merge cells (click again to unmerge)" on={merges.some(m => !(m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2))} onClick={toggleMerge}><Ico n="merge" /></TBtn>
        <TSep />
        <TBtn title="Filter: add a ▾ to the header row and hide rows by value" on={filtersOn} onClick={() => { setFiltersOn(o => !o); setFilters({}); setCondFilters({}); }}><Ico n="filter" /></TBtn>
        <Pop className="sx-btn" title="Sort" label={<><Ico n="sort" />▾</>}>
          {close => (<><Item onClick={() => { sortBy(sel.c, 1); close(); }}>Sort sheet by {colName(sel.c)}, A → Z</Item><Item onClick={() => { sortBy(sel.c, -1); close(); }}>Sort sheet by {colName(sel.c)}, Z → A</Item></>)}
        </Pop>
        <Pop className="sx-btn" title="Freeze rows and columns" active={frozen > 0 || fc > 0} label={<><Ico n="freeze" />▾</>}>
          {close => (<>
            <Item checked={frozen === 0} onClick={() => { tx(() => tab.map.set('frozen', 0)); close(); }}>No frozen rows</Item>
            <Item checked={frozen === 1} onClick={() => { tx(() => tab.map.set('frozen', 1)); close(); }}>1 row</Item>
            <Item checked={frozen === 2} onClick={() => { tx(() => tab.map.set('frozen', 2)); close(); }}>2 rows</Item>
            <Item onClick={() => { tx(() => tab.map.set('frozen', sel.r + 1)); close(); }}>Up to row {sel.r + 1}</Item>
            <Divider />
            <Item checked={fc === 0} onClick={() => { tx(() => tab.map.set('frozenCols', 0)); close(); }}>No frozen columns</Item>
            <Item checked={fc === 1} onClick={() => { tx(() => tab.map.set('frozenCols', 1)); close(); }}>1 column</Item>
            <Item checked={fc === 2} onClick={() => { tx(() => tab.map.set('frozenCols', 2)); close(); }}>2 columns</Item>
            <Item onClick={() => { tx(() => tab.map.set('frozenCols', sel.c + 1)); close(); }}>Up to column {colName(sel.c)}</Item>
          </>)}
        </Pop>
        <TSep />
        <TBtn title="Insert a chart from the selected cells" onClick={() => { setChartEdit(null); setDlg('chart'); }}><Ico n="chart" /></TBtn>
        <TBtn title="Pivot table from the selected cells" onClick={() => setPivotDlg({})}><Ico n="table" /></TBtn>
        <TBtn title="Find and replace (Ctrl+F)" on={!!find} onClick={() => setFind(f => (f ? null : { q: '', rep: '', idx: 0, replace: false }))}><Ico n="search" /></TBtn>
      </OverflowRow>
      {hasFeed && feedCols > 0 && !noteHintOff && tab && String(tCells(tab.map).get(cellKey(0, feedCols)) ?? '').trim() !== '' && (
        <div role="note" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 12px', fontSize: 12, color: 'var(--k-6b7280, #6b7280)', background: 'var(--k-fffbeb, #fffbeb)', borderBottom: '1px solid var(--k-e5e7eb)' }}>
          <span style={{ flex: 1, minWidth: 0 }}>Notes you type in the team columns are also saved on each contact’s card — {isPrivate ? 'where the whole team can read them, even though this sheet is private.' : 'where the whole team can read them.'}</span>
          <button type="button" aria-label="Dismiss" title="Don’t show again for this sheet" onClick={() => { setNoteHintOff(true); try { localStorage.setItem(noteKey, '1'); } catch { /* fine */ } }} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 15, color: 'inherit', padding: '0 4px', minHeight: 24 }}>✕</button>
        </div>
      )}
      {/* formula bar (minHeight on its boxes: the site-wide 48px input height would triple this row on a computer) */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: isMobile ? '4px 10px' : '2px 10px', borderBottom: '1px solid var(--k-e5e7eb)' }}>
        <input aria-label="Name box — type a cell or range, like D12 or A1:C10, and press Enter to go there" title="Type a cell or range (D12, A1:C10) and press Enter to go there"
          value={nameBox ?? rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} spellCheck={false} autoComplete="off"
          onFocus={e => { setNameBox(rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })); e.currentTarget.select(); }}
          onChange={e => setNameBox(e.target.value)}
          onBlur={() => setNameBox(null)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const rg = parseRange(nameBox ?? '');
              if (!rg) { onToast('Type a cell like D12, or a range like A1:C10'); return; }
              if (rg.r2 >= rows || rg.c2 >= ncols) { onToast(`That is outside this sheet — it goes to ${colName(ncols - 1)}${rows}`); return; }
              const { r1, c1, r2, c2 } = rg;
              moveTo(r1, c1);                                   // scrolls the first cell into view
              const next = { r: r1, c: c1, r2, c2 }; selRef.current = next; setSel(next);
              setNameBox(null); wrap.current?.focus();
            } else if (e.key === 'Escape') { setNameBox(null); wrap.current?.focus(); }
          }}
          style={{ width: 76, minWidth: 64, minHeight: isMobile ? undefined : 24, height: isMobile ? undefined : 24, boxSizing: 'border-box', textAlign: 'center', fontSize: 12.5, fontWeight: 600, color: 'var(--k-374151)', border: '1px solid var(--k-e5e7eb)', borderRadius: 6, padding: isMobile ? '4px 6px' : '0 6px', background: 'var(--k-fff)', fontFamily: "'DM Sans',sans-serif" }} />
        <span style={{ color: 'var(--k-9ca3af)', fontStyle: 'italic', fontSize: 13 }}>fx</span>
        <input ref={barRef} value={activeRaw} aria-label="Cell contents"
          onFocus={() => { barSkipBlur.current = false; setBar(raw(sel.r, sel.c)); }}
          onChange={e => { refSpan.current = null; setAcOff(false); setAcIdx(-1); setCaret(e.target.selectionStart ?? e.target.value.length); if (edit) setEdit({ ...edit, text: e.target.value }); else setBar(e.target.value); }}
          onKeyUp={e => setCaret(e.currentTarget.selectionStart ?? 0)} onClick={e => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={e => { if (sugKey(e)) return; if (e.key === 'Enter') { e.preventDefault(); const t = edit ? edit.text : bar ?? ''; if (edit) setEdit(null); setBar(null); setCell(sel.r, sel.c, t); barSkipBlur.current = true; wrap.current?.focus(); } else if (e.key === 'Escape') { barSkipBlur.current = true; setBar(null); setEdit(null); wrap.current?.focus(); } }}
          onBlur={() => { if (barSkipBlur.current) { barSkipBlur.current = false; setBar(null); return; } if (bar !== null && bar !== raw(sel.r, sel.c)) setCell(sel.r, sel.c, bar); setBar(null); }}
          style={{ flex: 1, minWidth: 0, minHeight: isMobile ? undefined : 24, height: isMobile ? undefined : 24, border: '1px solid var(--k-e5e7eb)', borderRadius: 6, padding: isMobile ? '4px 8px' : '0 8px', fontSize: 13, fontFamily: "'DM Sans',sans-serif", background: 'var(--k-fff)', color: 'var(--k-1a1a1a)' }} />
      </div>
      {anchorEl && (sugs.length > 0 || hintDoc) && (() => {
        const rc = anchorEl.getBoundingClientRect();
        const parts = hintDoc ? hintDoc.sig.replace(/\)$/, '').split('(') : [];
        const args = hintDoc ? (parts[1] ?? '').split(/,\s*/) : [];
        return (
          <div style={{ position: 'fixed', top: rc.bottom + 3, left: Math.max(8, Math.min(rc.left, window.innerWidth - 360)), zIndex: 1500, width: 340, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 10px 30px rgba(0,0,0,.2)', overflow: 'hidden', fontSize: 12.5 }} onMouseDown={e => e.preventDefault()}>
            {hintDoc && <div style={{ padding: '7px 10px', background: 'var(--k-f9fafb)', borderBottom: sugs.length ? '1px solid var(--k-e5e7eb)' : undefined }}>
              <div style={{ fontFamily: 'ui-monospace,Menlo,monospace' }}>{parts[0]}({args.map((a, i) => <span key={i}>{i ? ', ' : ''}<span style={{ fontWeight: i === Math.min(fctx?.arg ?? 0, args.length - 1) ? 800 : 400, color: i === Math.min(fctx?.arg ?? 0, args.length - 1) ? '#a06a12' : undefined }}>{a}</span></span>)})</div>
              <div style={{ color: 'var(--k-6b7280)', marginTop: 2 }}>{hintDoc.desc}</div>
            </div>}
            {sugs.map((f, i) => (
              <div key={f.name} onMouseDown={e => { e.preventDefault(); acceptSug(f.name); }} style={{ padding: '6px 10px', cursor: 'pointer', background: i === acIdx ? 'var(--k-fdf6e9)' : undefined, display: 'flex', gap: 8, alignItems: 'baseline' }}>
                <b style={{ fontFamily: 'ui-monospace,Menlo,monospace' }}>{f.name}</b><span style={{ color: 'var(--k-6b7280)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.desc}</span>
              </div>
            ))}
            {sugs.length > 0 && <div style={{ padding: '4px 10px', color: 'var(--k-9ca3af)', fontSize: 11, borderTop: '1px solid var(--k-e5e7eb)' }}>Tab to insert · ↑↓ to choose · Esc to close</div>}
          </div>
        );
      })()}
      {find && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderBottom: '1px solid var(--k-e5e7eb)', background: 'var(--k-f9fafb)', flexWrap: 'wrap' }}>
          <input autoFocus value={find.q} placeholder="Find" onChange={e => setFind({ ...find, q: e.target.value, idx: 0 })} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); goMatch(find.idx + (e.shiftKey ? -1 : 1)); } else if (e.key === 'Escape') setFind(null); }} style={{ height: 28, minHeight: isMobile ? undefined : 28, border: '1px solid var(--k-d1d5db)', borderRadius: 6, padding: '0 8px', fontSize: 13, width: 160 }} />
          <span style={{ fontSize: 12, color: 'var(--k-6b7280)', minWidth: 54 }}>{find.q ? (matches.length ? `${(find.idx % matches.length) + 1} of ${matches.length}` : 'No match') : ''}</span>
          <button type="button" style={tb} onClick={() => goMatch(find.idx - 1)} aria-label="Previous match">↑</button>
          <button type="button" style={tb} onClick={() => goMatch(find.idx + 1)} aria-label="Next match">↓</button>
          {find.replace ? (<>
            <input value={find.rep} placeholder="Replace with" onChange={e => setFind({ ...find, rep: e.target.value })} style={{ height: 28, minHeight: isMobile ? undefined : 28, border: '1px solid var(--k-d1d5db)', borderRadius: 6, padding: '0 8px', fontSize: 13, width: 160 }} />
            <button type="button" style={tb} onClick={replaceOne}>Replace</button>
            <button type="button" style={tb} onClick={replaceAll}>Replace all</button>
          </>) : <button type="button" style={tb} onClick={() => setFind({ ...find, replace: true })}>Replace…</button>}
          <button type="button" style={tb} onClick={() => setFind(null)} aria-label="Close find">✕</button>
        </div>
      )}
      {/* grid */}
      <div ref={wrap} tabIndex={0} onKeyDown={onKeyDown} onContextMenu={onContext} style={{ flex: 1, minHeight: 0, position: 'relative', outline: 'none', userSelect: 'none', overflow: 'hidden' }}
        onCopy={e => { if (edit || bar !== null) return; e.preventDefault(); e.clipboardData.setData('text/plain', doCopy(false)); }}
        onCut={e => { if (edit || bar !== null) return; e.preventDefault(); e.clipboardData.setData('text/plain', doCopy(true)); }}
        onPaste={e => { if (edit || bar !== null) return; e.preventDefault(); paste(e.clipboardData.getData('text/plain')); }}>
        {/* corner + column letters */}
        <div style={{ position: 'absolute', top: 0, left: 0, width: NUM_W, height: HEAD_H, background: 'var(--k-f3f4f6)', borderRight: '1px solid var(--k-d1d5db)', borderBottom: '1px solid var(--k-d1d5db)', zIndex: 6, boxSizing: 'border-box' }} onClick={() => setSel({ r: 0, c: 0, r2: rows - 1, c2: ncols - 1 })} />
        {(() => {
          const head = (c: number) => (
            <div key={c} onMouseDown={e => beginColDrag(c, e)} onMouseEnter={() => setHoverCol(c)} onMouseLeave={() => setHoverCol(h => (h === c ? null : h))} onClick={e => { if (suppressClick.current) return; setSel(e.shiftKey ? { ...sel, c2: c } : { r: 0, c, r2: rows - 1, c2: c }); wrap.current?.focus(); }}
              onContextMenu={e => { e.preventDefault(); e.stopPropagation(); if (!(c >= R.c1 && c <= R.c2)) setSel({ r: 0, c, r2: rows - 1, c2: c }); setCtx({ x: e.clientX, y: e.clientY, r: 0, c, head: 'col' }); }}
              style={{ position: 'absolute', left: lefts[c], width: widths[c], height: HEAD_H, lineHeight: `${HEAD_H}px`, textAlign: 'center', fontSize: 12, fontWeight: 600, color: c >= R.c1 && c <= R.c2 ? '#a06a12' : 'var(--k-6b7280)', background: c >= R.c1 && c <= R.c2 ? 'var(--k-fdf6e9)' : 'var(--k-f3f4f6)', borderRight: '1px solid var(--k-d1d5db)', boxSizing: 'border-box', cursor: movableCol(c) ? 'grab' : 'pointer' }}>
              {colName(c)}
              {(hoverCol === c || (R.c1 === R.c2 && R.c1 === c && R.r1 === 0 && R.r2 >= rows - 1)) && widths[c] > 70 && (
                <span role="button" aria-label={`Column ${colName(c)} menu`} title="Column menu — sort A→Z / Z→A, move, insert, delete, hide…"
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault(); const rc = (e.currentTarget as HTMLElement).getBoundingClientRect(); if (!(c >= R.c1 && c <= R.c2)) setSel({ r: 0, c, r2: rows - 1, c2: c }); setCtx({ x: Math.max(8, rc.left - 150), y: rc.bottom + 2, r: 0, c, head: 'col' }); }} onClick={e => e.stopPropagation()}
                  style={{ position: 'absolute', right: 8, top: 0, width: 16, height: HEAD_H, fontSize: 11, color: '#a06a12', cursor: 'pointer', zIndex: 3 }}>▾</span>
              )}
              <span onMouseDown={e => beginResize(c, e)} onDoubleClick={e => { e.stopPropagation(); autoFit(c); }} title="Drag to resize, double-click to fit" style={{ position: 'absolute', right: -3, top: 0, width: 7, height: HEAD_H, cursor: 'col-resize', zIndex: 2 }} />
            </div>
          );
          return (<>
            <div style={{ position: 'absolute', top: 0, left: NUM_W, right: 0, height: HEAD_H, overflow: 'hidden', zIndex: 4, background: 'var(--k-f3f4f6)', borderBottom: '1px solid var(--k-d1d5db)', boxSizing: 'border-box' }}>
              <div style={{ position: 'relative', width: totalW, height: HEAD_H, transform: `translateX(${-scroll.left}px)` }}>{bodyCols.map(head)}</div>
            </div>
            {fc > 0 && <div style={{ position: 'absolute', top: 0, left: NUM_W, width: fcW, height: HEAD_H, overflow: 'hidden', zIndex: 5, background: 'var(--k-f3f4f6)', borderBottom: '1px solid var(--k-d1d5db)', borderRight: '2px solid var(--k-d1d5db)', boxSizing: 'content-box' }}><div style={{ position: 'relative', width: fcW, height: HEAD_H }}>{frozenCols.map(head)}</div></div>}
          </>);
        })()}
        {/* row numbers */}
        <div style={{ position: 'absolute', top: HEAD_H, left: 0, width: NUM_W, bottom: 0, overflow: 'hidden', zIndex: 4, background: 'var(--k-f3f4f6)', borderRight: '1px solid var(--k-d1d5db)', boxSizing: 'border-box' }}>
          <div style={{ position: 'relative', height: tops[nRows], transform: `translateY(${-scroll.top}px)` }}>
            {visI(firstI, lastI).map(rowNum)}
          </div>
          {frozen > 0 && (
            <div style={{ position: 'absolute', top: 0, left: 0, width: NUM_W, height: frozenH, background: 'var(--k-f3f4f6)', zIndex: 2 }}>
              {visI(0, Math.min(frozen, nRows) - 1).map(rowNum)}
            </div>
          )}
        </div>
        {/* cells */}
        <div ref={body} onScroll={e => setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })}
          onMouseDown={onMouseDown} onMouseMove={onMouseMove} onDoubleClick={onDouble}
          style={{ position: 'absolute', top: HEAD_H, left: NUM_W, right: 0, bottom: 0, overflow: 'auto' }}>
          <div style={{ position: 'relative', width: totalW, height: tops[nRows] }}>
            {visI(firstI, lastI).flatMap(i => visI(c0, c1).filter(c => widths[c] > 0).map(c => paint(i, c)))}
            {charts.map(d => {
              const g0 = chartTmp[d.id] ?? { x: d.x, y: d.y, w: d.w, h: d.h }; const g = { x: g0.x * Z, y: g0.y * Z, w: g0.w * Z, h: g0.h * Z };
              return (
                <div key={d.id} onMouseDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}
                  style={{ position: 'absolute', left: g.x, top: g.y, width: g.w, height: g.h, background: 'var(--k-fff)', border: '1px solid var(--k-d1d5db)', borderRadius: 8, boxShadow: '0 6px 20px rgba(0,0,0,.16)', zIndex: 4, overflow: 'hidden', display: 'flex', flexDirection: 'column', userSelect: 'none' }}>
                  <div onMouseDown={e => dragChart(d, 'move', e)} style={{ display: 'flex', alignItems: 'center', padding: '5px 8px', background: 'var(--k-f9fafb)', borderBottom: '1px solid var(--k-e5e7eb)', cursor: 'move', gap: 6 }}>
                    <span style={{ flex: 1, fontSize: 12.5, fontWeight: 700, color: 'var(--k-374151)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title || 'Chart'}</span>
                    <button type="button" onMouseDown={e => e.stopPropagation()} onClick={() => { setChartEdit(d); setDlg('chart'); }} aria-label="Edit chart" style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 13 }}>✎</button>
                    <button type="button" onMouseDown={e => e.stopPropagation()} onClick={() => deleteChart(d.id)} aria-label="Delete chart" style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 14, color: 'var(--k-dc2626)' }}>✕</button>
                  </div>
                  <div style={{ flex: 1, minHeight: 0 }}><ChartSvg type={d.type} data={chartData(d)} w={g.w - 2} h={g.h - 32} /></div>
                  <span onMouseDown={e => dragChart(d, 'size', e)} style={{ position: 'absolute', right: 0, bottom: 0, width: 16, height: 16, cursor: 'nwse-resize', background: 'linear-gradient(135deg, transparent 50%, #9ca3af 50%)' }} />
                </div>
              );
            })}
          </div>
        </div>
        {frozen > 0 && (
          <div style={{ position: 'absolute', top: HEAD_H, left: NUM_W, right: 0, height: frozenH, overflow: 'hidden', zIndex: 2, pointerEvents: 'none', borderBottom: '2px solid var(--k-d1d5db)', boxSizing: 'content-box', background: 'var(--k-fff)' }}>
            <div style={{ position: 'relative', width: totalW, height: frozenH, transform: `translateX(${-scroll.left}px)` }}>
              {visI(0, Math.min(frozen, nRows) - 1).flatMap(i => bodyCols.map(c => paint(i, c)))}
            </div>
          </div>
        )}
        {fc > 0 && (
          <div style={{ position: 'absolute', top: HEAD_H + frozenH, left: NUM_W, width: fcW, bottom: 0, overflow: 'hidden', zIndex: 3, pointerEvents: 'none', borderRight: '2px solid var(--k-d1d5db)', boxSizing: 'content-box', background: 'var(--k-fff)' }}>
            <div style={{ position: 'relative', width: fcW, height: tops[nRows], transform: `translateY(${-scroll.top - frozenH}px)` }}>
              {visI(firstI, lastI).flatMap(i => frozenCols.map(c => paint(i, c)))}
            </div>
          </div>
        )}
        {fc > 0 && frozen > 0 && (
          <div style={{ position: 'absolute', top: HEAD_H, left: NUM_W, width: fcW, height: frozenH, overflow: 'hidden', zIndex: 4, pointerEvents: 'none', borderRight: '2px solid var(--k-d1d5db)', borderBottom: '2px solid var(--k-d1d5db)', boxSizing: 'content-box', background: 'var(--k-fff)' }}>
            <div style={{ position: 'relative', width: fcW, height: frozenH }}>{visI(0, Math.min(frozen, nRows) - 1).flatMap(i => frozenCols.map(c => paint(i, c)))}</div>
          </div>
        )}
        {/* selection frame, peers, editor, dropdowns */}
        <div style={{ position: 'absolute', top: HEAD_H, left: NUM_W, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none', zIndex: 5 }}>
          <div style={{ position: 'absolute', ...selBox, border: '2px solid #c9922c', boxSizing: 'border-box', pointerEvents: 'none' }}>
            {!edit && <span onMouseDown={beginFill} title="Drag to fill" style={{ position: 'absolute', right: -5, bottom: -5, width: 9, height: 9, background: '#c9922c', border: '1px solid #fff', pointerEvents: 'auto', cursor: 'crosshair' }} />}
          </div>
          {fill && <div style={{ position: 'absolute', top: sy(Math.max(0, idxOf(Math.min(R.r1, fill.r)))), left: sx(Math.min(R.c1, fill.c)), width: lefts[Math.max(R.c2, fill.c) + 1] - lefts[Math.min(R.c1, fill.c)], height: tops[Math.max(0, idxOf(Math.max(R.r2, fill.r))) + 1] - tops[Math.max(0, idxOf(Math.min(R.r1, fill.r)))], border: '2px dashed #c9922c', boxSizing: 'border-box' }} />}
          {peerBoxes}
          {refBoxes}
          {colDrag && <div style={{ position: 'absolute', top: 0, bottom: 0, left: sx(colDrag.to) + (colDrag.to > colDrag.from ? widths[colDrag.to] : 0) - 1, width: 3, background: '#c9922c', pointerEvents: 'none', zIndex: 7 }} />}
          {rowDrag && idxOf(rowDrag.to) >= 0 && <div style={{ position: 'absolute', left: 0, right: 0, top: sy(idxOf(rowDrag.to)) + (idxOf(rowDrag.to) > idxOf(rowDrag.from) ? heights[idxOf(rowDrag.to)] : 0) - 1, height: 3, background: '#c9922c', pointerEvents: 'none', zIndex: 7 }} />}
          {selValid?.t === 'list' && !edit && <button type="button" onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setDd({ r: sel.r, c: sel.c }); }} aria-label="Choose from the list" style={{ position: 'absolute', top: act.top + 3, left: act.left + act.w - 24, width: 20, height: 20, border: 'none', borderRadius: 4, background: 'rgba(201,146,44,.18)', color: '#a06a12', fontSize: 11, cursor: 'pointer', pointerEvents: 'auto', padding: 0 }}>▾</button>}
          {dd && (() => { const v = getValid(ydoc, tabId, dd.r, dd.c); const i = Math.max(0, idxOf(dd.r)); return v?.t === 'list' ? (
            <>
              <div onMouseDown={() => setDd(null)} style={{ position: 'fixed', inset: 0, pointerEvents: 'auto', zIndex: 8 }} />
              <div role="listbox" style={{ position: 'absolute', top: sy(i) + heights[i], left: sx(dd.c), minWidth: Math.max(widths[dd.c], 160), maxHeight: 240, overflowY: 'auto', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, boxShadow: '0 12px 36px rgba(0,0,0,.2)', padding: 4, pointerEvents: 'auto', zIndex: 9 }}>
                {(choicesOf(v) ?? []).map(o => <button key={o} type="button" role="option" aria-selected={raw(dd.r, dd.c) === o} onMouseDown={e => { e.preventDefault(); setCell(dd.r, dd.c, o); setDd(null); wrap.current?.focus(); }} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', border: 'none', background: raw(dd.r, dd.c) === o ? 'var(--k-fdf6e9)' : 'none', borderRadius: 5, cursor: 'pointer', fontSize: 13.5, fontFamily: "'DM Sans',sans-serif", color: 'var(--k-1a1a1a)' }}>{o}</button>)}
                <button type="button" onMouseDown={e => { e.preventDefault(); setCell(dd.r, dd.c, ''); setDd(null); }} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 12.5, color: 'var(--k-9ca3af)', fontFamily: "'DM Sans',sans-serif" }}>Clear</button>
              </div>
            </>) : null; })()}
          {edit && (
            <input ref={el => { editor.current = el; if (el && document.activeElement !== el) { el.focus(); const n = el.value.length; el.setSelectionRange(n, n); } }} value={edit.text} onChange={e => { refSpan.current = null; setAcOff(false); setAcIdx(-1); setCaret(e.target.selectionStart ?? e.target.value.length); setEdit({ ...edit, text: e.target.value }); }} onKeyUp={e => setCaret(e.currentTarget.selectionStart ?? 0)} onClick={e => setCaret(e.currentTarget.selectionStart ?? 0)} aria-label="Edit cell"
              onKeyDown={e => {
                if (sugKey(e)) { e.stopPropagation(); return; }
                const m_ = e.metaKey || e.ctrlKey, k_ = e.key.toLowerCase();
                if (m_ && (k_ === 'b' || k_ === 'i' || k_ === 'u' || (e.shiftKey && k_ === 'x'))) { e.preventDefault(); e.stopPropagation(); if (k_ === 'b') toggleBold(); else toggleFmt(k_ === 'i' ? 'i' : k_ === 'u' ? 'u' : 's'); return; }
                if (e.key === 'Enter') { e.preventDefault(); commitEdit('down'); }
                else if (e.key === 'Tab') { e.preventDefault(); commitEdit('right'); }
                else if (e.key === 'Escape') { e.preventDefault(); setEdit(null); wrap.current?.focus(); }
                e.stopPropagation();
              }}
              onBlur={() => { if (editor.current && document.activeElement?.getAttribute('aria-label') === 'Cell contents') return; commitEdit('stay'); }}
              style={{ position: 'absolute', pointerEvents: 'auto', top: sy(Math.max(0, idxOf(edit.r))), left: sx(edit.c), width: Math.max(widths[edit.c], 140), height: Math.max(ROW_H, heights[Math.max(0, idxOf(edit.r))]), minHeight: isMobile ? undefined : 0, boxSizing: 'border-box', border: '2px solid #c9922c', outline: 'none', padding: '0 5px', fontSize: (fmtOf(edit.r, edit.c).fs ?? 13) * Z, fontFamily: fontCss(fmtOf(edit.r, edit.c).ff) ?? "'DM Sans',sans-serif", background: 'var(--k-fff)', color: 'var(--k-1a1a1a)', zIndex: 6, userSelect: 'text' }} />
          )}
        </div>
      </div>
      {/* filter menu */}
      {filterMenu && (() => {
        const c = filterMenu.c; const vals = new Map<string, number>();
        for (let r = hdrRows; r < rows; r++) { const t = formatVal(evaluator.value(null, r, c), fmtOf(r, c)); vals.set(t, (vals.get(t) ?? 0) + 1); }
        const list = [...vals.entries()].filter(([t]) => t.toLowerCase().includes(filterMenu.q.toLowerCase())).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).slice(0, 300);
        const hidden = new Set(filters[c] ?? []);
        const setHidden = (s: Set<string>) => setFilters(f => { const n = { ...f }; if (s.size) n[c] = [...s]; else delete n[c]; return n; });
        return (
          <>
            <div onMouseDown={() => setFilterMenu(null)} style={{ position: 'fixed', inset: 0, zIndex: 1300 }} />
            <div role="dialog" aria-label="Filter" style={{ position: 'fixed', top: 150, left: Math.max(12, Math.min(window.innerWidth - 270, (body.current?.getBoundingClientRect().left ?? 0) + sx(c))), zIndex: 1301, width: 260, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, boxShadow: '0 12px 36px rgba(0,0,0,.22)', padding: 10 }}>
              <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                <button type="button" style={tb} onClick={() => { sortBy(c, 1); setFilterMenu(null); }}>Sort A→Z</button>
                <button type="button" style={tb} onClick={() => { sortBy(c, -1); setFilterMenu(null); }}>Z→A</button>
              </div>
              <input autoFocus value={filterMenu.q} onChange={e => setFilterMenu({ c, q: e.target.value })} placeholder="Search values" style={{ width: '100%', height: 30, border: '1px solid var(--k-d1d5db)', borderRadius: 6, padding: '0 8px', fontSize: 13, boxSizing: 'border-box' }} />
              <div style={{ display: 'flex', gap: 10, margin: '6px 0', fontSize: 12.5 }}>
                <button type="button" onClick={() => setHidden(new Set())} style={{ border: 'none', background: 'none', color: '#a06a12', cursor: 'pointer', padding: 0 }}>Select all</button>
                <button type="button" onClick={() => setHidden(new Set([...hidden, ...list.map(x => x[0])]))} style={{ border: 'none', background: 'none', color: '#a06a12', cursor: 'pointer', padding: 0 }}>Clear</button>
              </div>
              <div style={{ maxHeight: 240, overflowY: 'auto' }}>
                {list.map(([t, n]) => (
                  <label key={t} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px', fontSize: 13, cursor: 'pointer' }}>
                    <input type="checkbox" checked={!hidden.has(t)} onChange={e => { const s = new Set(hidden); if (e.target.checked) s.delete(t); else s.add(t); setHidden(s); }} />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t === '' ? '(blank)' : t}</span><span style={{ color: 'var(--k-9ca3af)', fontSize: 11.5 }}>{n}</span>
                  </label>
                ))}
              </div>
              <div style={{ borderTop: '1px solid var(--k-e5e7eb)', marginTop: 8, paddingTop: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--k-6b7280)', marginBottom: 4 }}>Or filter by condition</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select value={condFilters[c]?.op ?? ''} onChange={e => { const op = e.target.value; setCondFilters(f => { const n = { ...f }; if (!op) delete n[c]; else n[c] = { op, val: n[c]?.val ?? '' }; return n; }); }} style={{ height: 30, border: '1px solid var(--k-d1d5db)', borderRadius: 6, fontSize: 12.5, flex: 1, minWidth: 0 }}>
                    <option value="">(none)</option><option value="contains">Text contains</option><option value="notcontains">Text does not contain</option><option value="eq">Is equal to</option><option value="ne">Is not equal to</option><option value="gt">Greater than</option><option value="lt">Less than</option><option value="ge">Greater than or equal</option><option value="le">Less than or equal</option><option value="empty">Is empty</option><option value="notempty">Is not empty</option>
                  </select>
                  {condFilters[c] && condFilters[c].op !== 'empty' && condFilters[c].op !== 'notempty' && <input value={condFilters[c].val} onChange={e => setCondFilters(f => ({ ...f, [c]: { ...f[c], val: e.target.value } }))} placeholder="Value" style={{ height: 30, width: 90, border: '1px solid var(--k-d1d5db)', borderRadius: 6, padding: '0 6px', fontSize: 12.5 }} />}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}><button type="button" style={{ ...tb, background: '#c9922c', color: '#fff', border: 'none' }} onClick={() => setFilterMenu(null)}>Done</button></div>
            </div>
          </>
        );
      })()}
      {/* right-click menu */}
      {ctx && (
        <>
          <div onMouseDown={() => setCtx(null)} onContextMenu={e => { e.preventDefault(); setCtx(null); }} style={{ position: 'fixed', inset: 0, zIndex: 1300 }} />
          <div role="menu" style={{ position: 'fixed', top: Math.max(8, Math.min(ctx.y, window.innerHeight - 500)), left: Math.min(ctx.x, window.innerWidth - 230), maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', zIndex: 1301, minWidth: 210, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, boxShadow: '0 12px 36px rgba(0,0,0,.22)', padding: 6 }}>
            {ctx.head === 'col' && <>
              <Item onClick={() => { sortBy(ctx.c, 1); setCtx(null); }}>Sort sheet A → Z</Item>
              <Item onClick={() => { sortBy(ctx.c, -1); setCtx(null); }}>Sort sheet Z → A</Item>
              <Divider />
            </>}
            <Item onClick={() => { const t = doCopy(false); void navigator.clipboard?.writeText(t).catch(() => {}); setCtx(null); }}>Copy</Item>
            <Item onClick={() => { const t = doCopy(true); void navigator.clipboard?.writeText(t).catch(() => {}); setCtx(null); }}>Cut</Item>
            <Item onClick={() => { setCtx(null); void navigator.clipboard?.readText().then(paste).catch(() => onToast('Use Ctrl+V to paste — the browser blocked reading the clipboard')); }}>Paste</Item>
            <Divider />
            {ctx.head === 'col' && movableCol(ctx.c) && R.c1 === R.c2 && <><Item onClick={() => { moveColBy(ctx.c, -1); setCtx(null); }}>Move column left</Item><Item onClick={() => { moveColBy(ctx.c, 1); setCtx(null); }}>Move column right</Item><Item onClick={() => { moveColTo(ctx.c, feedCols && ctx.c >= feedCols ? feedCols : 0); setCtx(null); }}>Move column to the front</Item><Item onClick={() => { moveColTo(ctx.c, feedCols && ctx.c < feedCols ? feedCols - 1 : ncols - 1); setCtx(null); }}>Move column to the end</Item><Divider /></>}
            {ctx.head !== 'col' && movable(ctx.r) && R.r1 === R.r2 && <><Item onClick={() => { moveRowBy(ctx.r, -1); setCtx(null); }}>Move row up</Item><Item onClick={() => { moveRowBy(ctx.r, 1); setCtx(null); }}>Move row down</Item><Item onClick={() => { moveRowTo(ctx.r, order[Math.min(frozen, nRows - 1)]); setCtx(null); }}>Move row to the top</Item><Item onClick={() => { moveRowTo(ctx.r, lastUsedRow()); setCtx(null); }}>Move row to the bottom</Item><Divider /></>}
            {ctx.head !== 'col' && <><Item onClick={() => { insertMany('row', R.r1, R.r2 - R.r1 + 1); setCtx(null); }}>Insert row above</Item><Item onClick={() => { insertMany('row', R.r2 + 1, R.r2 - R.r1 + 1); setCtx(null); }}>Insert row below</Item></>}
            {ctx.head !== 'row' && <><Item onClick={() => { insertMany('col', R.c1, R.c2 - R.c1 + 1); setCtx(null); }}>Insert column left</Item><Item onClick={() => { insertMany('col', R.c2 + 1, R.c2 - R.c1 + 1); setCtx(null); }}>Insert column right</Item></>}
            {ctx.head !== 'col' && <Item danger onClick={() => { deleteMany('row', R.r1, R.r2); setCtx(null); }}>Delete row{R.r2 > R.r1 ? 's' : ''}</Item>}
            {ctx.head !== 'row' && <Item danger onClick={() => { deleteMany('col', R.c1, R.c2); setCtx(null); }}>Delete column{R.c2 > R.c1 ? 's' : ''}</Item>}
            <Item onClick={() => { clearRange(); setCtx(null); }}>Clear contents</Item>
            {ctx.head !== 'col' && <Item onClick={() => { hide('row'); setCtx(null); }}>Hide row{R.r2 > R.r1 ? 's' : ''}</Item>}
            {ctx.head !== 'row' && <Item onClick={() => { hide('col'); setCtx(null); }}>Hide column{R.c2 > R.c1 ? 's' : ''}</Item>}
            {hiddenCount > 0 && <Item onClick={() => { unhideAll(); setCtx(null); }}>Show hidden rows and columns</Item>}
            <Divider />
            {ctx.head !== 'col' && <>
              <Item onClick={() => { sortBy(ctx.c, 1); setCtx(null); }}>Sort sheet by {colName(ctx.c)}, A → Z</Item>
              <Item onClick={() => { sortBy(ctx.c, -1); setCtx(null); }}>Sort sheet by {colName(ctx.c)}, Z → A</Item>
              <Divider />
            </>}
            <Item hint="Ctrl+Alt+M" onClick={() => { onCommentAt({ tabId, r: sel.r, c: sel.c }); setCtx(null); }}>Comment…</Item>
            <Item onClick={() => { setDlg('note'); setCtx(null); }}>{selNote ? 'Edit note…' : 'Add a note…'}</Item>
            <Item onClick={() => { setDlg('valid'); setCtx(null); }}>Dropdown / checkbox…</Item>
            <Item onClick={() => { setDlg('cond'); setCtx(null); }}>Conditional formatting…</Item>
          </div>
        </>
      )}
      {dlg === 'cond' && (
        <CondDialog rangeText={rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} rules={rules} onClose={() => setDlg(null)}
          onDelete={id => tx(() => { const l = condList(ydoc); const i = l.toArray().findIndex(s => { try { return (JSON.parse(s) as CondRule).id === id; } catch { return false; } }); if (i >= 0) l.delete(i, 1); })}
          onAdd={x => { const rg = parseRange(x.range); if (!rg) return 'Type a range like A2:D50'; if ((x.op !== 'empty' && x.op !== 'notempty') && x.val === '') return 'Enter a value to compare with'; tx(() => condList(ydoc).push([JSON.stringify({ id: newId(), tab: tabId, ...rg, op: x.op, val: x.val, bg: x.bg, fg: x.fg, ...(x.b ? { b: 1 } : {}) } satisfies CondRule)])); return null; }} />
      )}
      {dlg === 'valid' && (
        <ValidDialog rangeText={rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} current={selValid} onClose={() => setDlg(null)}
          onApply={rule => tx(() => forEachSel((r, c) => { const k = mkey(tabId, r, c); if (!rule) validMap(ydoc).delete(k); else validMap(ydoc).set(k, JSON.stringify(rule)); if (rule?.t === 'check' && !/^(true|false)$/i.test(raw(r, c))) tCells(tab.map).set(cellKey(r, c), 'FALSE'); }))} />
      )}
      {dlg === 'protect' && (
        <ProtectDialog rangeText={rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} onClose={() => setDlg(null)}
          locks={locks.map<LockInfo>(l => ({ id: l.id, label: rangeLabel(l), by: l.by, byName: l.byName, mine: l.by === userId }))}
          canManage={l => l.by === userId || isAdmin}
          onRemove={id => tx(() => { const li = lockList(ydoc); const i = li.toArray().findIndex(x => { try { return (JSON.parse(x) as LockRange).id === id; } catch { return false; } }); if (i >= 0) li.delete(i, 1); })}
          onAdd={rg_ => { const rg = parseRange(rg_); if (!rg) return 'Type a range like A1:D1'; tx(() => lockList(ydoc).push([JSON.stringify({ id: newId(), tab: tabId, ...rg, by: userId, byName: me.name } satisfies LockRange)])); return null; }} />
      )}
      {pivotDlg && (() => {
        const editTab = pivotDlg.edit ? tabs.find(x => x.id === pivotDlg.edit) : undefined; const ed = editTab ? parsePivot(editTab.map.get('pivot')) : null;
        const srcTab = ed ? tabs.find(x => x.name === ed.src) ?? tab : tab;
        return <PivotDialog rangeText={rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} onClose={() => setPivotDlg(null)}
          initial={ed ? { range: rangeLabel(ed), rowCol: ed.rowCol - ed.c1, colCol: ed.colCol === null ? null : ed.colCol - ed.c1, valCol: ed.valCol - ed.c1, agg: ed.agg } : undefined}
          headersOf={rg_ => { const rg = parseRange(rg_); if (!rg || rg.c2 - rg.c1 > 59 || !srcTab) return null; return Array.from({ length: rg.c2 - rg.c1 + 1 }, (_, i) => String(evaluator.value(srcTab.name, rg.r1, rg.c1 + i) ?? '')); }}
          onSave={f => savePivot(f, editTab, srcTab)} />;
      })()}
      {importDlg && <ImportDialog onClose={() => setImportDlg(false)} onInsert={(nm, rg_) => { const t = `=IMPORTRANGE("${nm.replace(/"/g, '')}","${rg_.replace(/"/g, '')}")`; setCell(sel.r, sel.c, t); }} />}
      {palette && <CommandPalette commands={commands} onClose={() => setPalette(false)} />}
      {helpDlg === 'keys' && <ShortcutsDialog onClose={() => setHelpDlg(null)} />}
      {helpDlg === 'funcs' && <FunctionsDialog docs={FUNCTION_DOCS} onClose={() => setHelpDlg(null)} />}
      {cleanDlg === 'dedupe' && <DedupeDialog headers={Array.from({ length: R.c2 - R.c1 + 1 }, (_, i) => shown(R.r1, R.c1 + i))} onRun={removeDuplicates} onClose={() => setCleanDlg(null)} />}
      {cleanDlg === 'split' && <SplitDialog onRun={splitText} onClose={() => setCleanDlg(null)} />}
      {dlg === 'chart' && (
        <ChartDialog initial={chartEdit ?? undefined} rangeText={chartEdit ? rangeLabel(chartEdit) : rangeLabel({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2 })} onClose={() => { setDlg(null); setChartEdit(null); }} onSave={v => saveChart(v, chartEdit)} />
      )}
      {crmRows && <SendToCrmDialog text={shown} rows={crmRows} ncols={ncols} authToken={authToken} onClose={() => setCrmRows(null)} onToast={onToast} />}
      {dlg === 'note' && (
        <NoteDialog addr={addr(sel.r, sel.c)} initial={selNote?.t ?? ''} onClose={() => setDlg(null)}
          onSave={t => tx(() => { const k = mkey(tabId, sel.r, sel.c); if (!t) notesMap(ydoc).delete(k); else notesMap(ydoc).set(k, JSON.stringify({ t, by: me.name, at: Date.now() } satisfies NoteInfo)); })} />
      )}
      {/* tabs along the bottom */}
      <div style={{ display: 'flex', alignItems: 'stretch', borderTop: '1px solid var(--k-d1d5db)', background: 'var(--k-f3f4f6)', flexShrink: 0, overflowX: 'auto', minHeight: isMobile ? 44 : 36 }}>
        <button type="button" onClick={addTab} title="Add a tab" aria-label="Add a tab" style={{ width: 40, border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 20, color: 'var(--k-6b7280)' }}>＋</button>
        <Pop up className="sx-btn" title="All sheets" label={<Ico n="list" />}>
          {close => (<>{tabs.map(t => <Item key={t.id} checked={t.id === tab.id} onClick={() => { setActiveId(t.id); setSel({ r: 0, c: 0, r2: 0, c2: 0 }); setEdit(null); close(); }}>{t.map.get('feed') ? '● ' : t.map.get('pivot') ? '▦ ' : ''}{t.name}</Item>)}</>)}
        </Pop>
        {tabs.map(t => {
          const onT = t.id === tab.id;
          return (
            <div key={t.id} style={{ position: 'relative', display: 'flex', alignItems: 'center', background: onT ? 'var(--k-fff)' : 'transparent', borderRight: '1px solid var(--k-e5e7eb)', borderTop: onT ? '2px solid #c9922c' : '2px solid transparent', flexShrink: 0 }}>
              {renaming?.id === t.id ? (
                <input autoFocus value={renaming.text} onChange={e => setRenaming({ id: t.id, text: e.target.value })} onBlur={() => { renameTab(t.id, renaming.text); setRenaming(null); }}
                  onKeyDown={e => { if (e.key === 'Enter') { renameTab(t.id, renaming.text); setRenaming(null); } else if (e.key === 'Escape') setRenaming(null); }}
                  style={{ width: 120, margin: '0 8px', fontSize: 13, border: '1px solid #c9922c', borderRadius: 4, padding: '2px 4px' }} />
              ) : (
                <button type="button" onClick={() => { setActiveId(t.id); setSel({ r: 0, c: 0, r2: 0, c2: 0 }); setEdit(null); }} onDoubleClick={() => setRenaming({ id: t.id, text: t.name })}
                  style={{ border: 'none', background: 'transparent', padding: '0 4px 0 14px', height: '100%', fontSize: 13, fontWeight: onT ? 700 : 500, color: onT ? 'var(--k-1a1a1a)' : 'var(--k-6b7280)', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap' }}>
                  {t.map.get('feed') ? '● ' : t.map.get('pivot') ? '▦ ' : ''}{t.name}
                </button>
              )}
              <button type="button" aria-label={`${t.name} options`} onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setTabMenu(m => (m?.id === t.id ? null : { id: t.id, left: Math.max(8, Math.min(r.left, window.innerWidth - 180)), bottom: window.innerHeight - r.top + 4 })); }} style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 8px', color: 'var(--k-9ca3af)', height: '100%' }}>▾</button>
              {tabMenu?.id === t.id && (
                <>
                  <div onClick={() => setTabMenu(null)} style={{ position: 'fixed', inset: 0, zIndex: 1300 }} />
                  <div role="menu" style={{ position: 'fixed', bottom: tabMenu.bottom, left: tabMenu.left, zIndex: 1301, minWidth: 160, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 12px 36px rgba(0,0,0,.18)', padding: 4 }}>
                    {([...(parsePivot(t.map.get('pivot')) ? [['Edit pivot…', () => { setActiveId(t.id); setPivotDlg({ edit: t.id }); }] as [string, () => void]] : []), ['Rename', () => setRenaming({ id: t.id, text: t.name })], ['Duplicate', () => dupTab(t.id)], ['Move left', () => moveTab(t.id, -1)], ['Move right', () => moveTab(t.id, 1)], ['Delete', () => deleteTab(t.id)]] as Array<[string, () => void]>).map(([label, fn]) => (
                      <button key={label} type="button" role="menuitem" onClick={() => { setTabMenu(null); fn(); }}
                        style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13.5, borderRadius: 6, color: label === 'Delete' ? 'var(--k-dc2626)' : 'var(--k-1a1a1a)', fontFamily: "'DM Sans',sans-serif" }}>{label}</button>
                    ))}
                  </div>
                </>
              )}
            </div>
          );
        })}
        <span style={{ flex: 1 }} />
        {stats && <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '0 14px', fontSize: 12.5, color: 'var(--k-374151)', whiteSpace: 'nowrap', flexShrink: 0 }}>
          {stats.n > 0 && <><span>Sum: <b>{stats.sum.toLocaleString('en-US', { maximumFractionDigits: 4 })}</b></span><span>Avg: <b>{(stats.sum / stats.n).toLocaleString('en-US', { maximumFractionDigits: 4 })}</b></span></>}
          <span>Count: <b>{stats.count}</b></span>
        </div>}
      </div>
    </div>
  );
}
