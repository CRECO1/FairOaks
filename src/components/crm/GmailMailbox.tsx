'use client';

import { assessEmail, looksSuspicious } from '@/lib/phish-check';
import { addPendingSend, elementReachable } from '@/lib/pending-sends';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LiveMessage, ThreadSummary, GLabel } from '@/lib/gmail-live';
import GmailFiles from './GmailFiles';
import { confirmDialog } from '@/lib/confirm-dialog';
import { parseIcs, describeWhen } from '@/lib/ics';
import { MessageFrame } from './MessageFrame';
import { CT, dayKey, when, whenLong, parseAddr, initials, colorFor } from './mail-format';
import { groupSends, type SentGroup } from '@/lib/sent-groups';
import { SentGroupCard, SentOverview, type Track, type OverviewItem } from './SentPanels';
import { mergeChain } from '@/lib/sent-chain';
import { InboxOverview, type InboxItem } from './InboxPanels';
import DocPreviewModal from './DocPreviewModal';
import { createClient } from '@/lib/supabase/client';

const supabase = createClient();
// CRM open tracking for emails sent from the CRM: per Gmail thread / message, so the live views can show "👁 Opened 3×".

// Your real Gmail inside the CRM. On a wide screen it is a two-pane inbox (list on the left, the conversation on the
// right, so you never lose your place); on a phone the list and the conversation are separate screens. Mail is read live
// from Gmail — nothing is copied — and Reply / Reply all / Forward open the CRM's Compose window, so what you send is
// still logged and tracked here. Opening a conversation only dims it locally (marking it read IN Gmail needs a wider
// Google permission). With that permission (gmail.modify) you can also mark read/unread, archive, star and trash right
// here — every change is applied to Gmail itself and can be undone.

const groupLabel = (ms: number) => {
  const now = Date.now();
  if (dayKey(ms) === dayKey(now)) return 'Today';
  if (dayKey(ms) === dayKey(now - 86_400_000)) return 'Yesterday';
  if (now - ms < 7 * 86_400_000) return 'Earlier this week';
  const d = new Date(ms), sameYear = d.toLocaleDateString('en-US', { ...CT, year: 'numeric' }) === new Date().toLocaleDateString('en-US', { ...CT, year: 'numeric' });
  return d.toLocaleDateString('en-US', { ...CT, month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
};
const addrCount = (raw: string | null | undefined) => (raw ?? '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).filter(s => s.trim()).length;
const fmtBytes = (n: number) => n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
// Preview text for a message or row: raw tracking links and invisible spacer characters (marketing mail like Crexi is mostly both) make a preview unreadable, so drop them.
const cleanPreview = (t: string) => t.replace(/^Sent to .{0,400}? — reply to include everyone\.\s*/i, '').replace(/https?:\/\/\S+/gi, ' ').replace(/\[(?:image|https?:)[^\]]*\]/gi, ' ').replace(/[\u200b-\u200f\u2060\ufeff\u00ad\u034f\u061c\u180e]+/g, ' ').replace(/\s+/g, ' ').trim();
const decodeSnippet = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const OPENED_KEY = 'crm-gmail-opened';
const loadOpened = (): Set<string> => { try { return new Set(JSON.parse(localStorage.getItem(OPENED_KEY) ?? '[]') as string[]); } catch { return new Set(); } };
const ageDays = (ms: number) => Math.floor((Date.now() - ms) / 86_400_000);
const ago = (iso: string | undefined) => { if (!iso) return ''; const d = ageDays(new Date(iso.length <= 10 ? iso + 'T12:00:00' : iso).getTime()); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 60 ? `${d} days ago` : `${Math.round(d / 30)} months ago`; };
// "YYYY-MM-DD" (Central time) for today + n days; nextMonday = the coming Monday.
const ymdPlus = (n: number) => { const d = new Date(`${new Date().toLocaleDateString('en-CA', CT)}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
const ymdNextMonday = () => { const d = new Date(`${new Date().toLocaleDateString('en-CA', CT)}T12:00:00`); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); return d.toLocaleDateString('en-CA'); };
const ymdLabel = (ymd: string) => new Date(`${ymd}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
// A conversation always reads oldest → newest (the order never changes when you open or fold things); the newest message and any
// you haven't read are open, the rest start folded.
const sortMsgs = (l: LiveMessage[]) => [...l].sort((a, b) => a.date - b.date);
const initialFolds = (l: LiveMessage[]) => new Set(l.filter((m, i) => i < l.length - 1 && !m.unread).map(m => m.id));
const ORDER_KEY = 'crm-gmail-thread-order';
const isInvite = (a: { name: string; mime: string }) => /\.ics$/i.test(a.name) || /^(text\/calendar|application\/ics)/i.test(a.mime);
// Spreadsheets / Word files open in the in-app viewer (parsed in the browser from our own endpoint); download stays one click away.
const viewable = (a: { name: string; mime: string }) => /\.(xlsx|xls|xlsm|csv|ods|docx)$/i.test(a.name) || /spreadsheetml|wordprocessingml|ms-excel/i.test(a.mime);
const previewable = (mime: string) => /^(application\/pdf|image\/(png|jpe?g|gif|webp))$/i.test(mime);

// In-session caches (gone on a full reload, which is fine): the list paints instantly from the last visit while a quiet
// refresh runs, and a conversation you hover or reopen is already there.
type ListCacheEntry = { threads: ThreadSummary[]; next: string | null; accounts: string[]; account: string | null };
const listCache = new Map<string, ListCacheEntry>();
// The list is also kept for this browser tab (sessionStorage, gone when the tab closes), so a reload paints the last list at once instead of
// an empty skeleton while a slow server catches up. The real list replaces it as soon as it arrives.
const LIST_KEY = 'crm-gmail-list:';
const readStoredList = (key: string): ListCacheEntry | undefined => {
  try {
    const v = JSON.parse(sessionStorage.getItem(LIST_KEY + key) ?? 'null') as ListCacheEntry | null;
    return v && Array.isArray(v.threads) && v.threads.length ? v : undefined;
  } catch { return undefined; }
};
const storeList = (key: string, e: ListCacheEntry) => { try { sessionStorage.setItem(LIST_KEY + key, JSON.stringify({ ...e, threads: e.threads.slice(0, 60) })); } catch { /* storage full or blocked */ } };
const clearListCache = () => {
  listCache.clear();
  try { for (const k of Object.keys(sessionStorage)) if (k.startsWith(LIST_KEY)) sessionStorage.removeItem(k); } catch { /* ignore */ }
};
const threadCache = new Map<string, LiveMessage[]>();
const inflight = new Map<string, Promise<LiveMessage[] | null>>();
const threadKey = (account: string | null, id: string, date: number) => `${account ?? ''}|${id}|${date}`;
async function loadThread(account: string | null, id: string, date: number): Promise<LiveMessage[] | null> {
  const key = threadKey(account, id, date);
  const hit = threadCache.get(key); if (hit) return hit;
  const running = inflight.get(key); if (running) return running;
  const job = (async () => {
    try {
      const r = await fetch(`/api/gmail/thread?id=${id}${account ? `&account=${encodeURIComponent(account)}` : ''}`);
      if (!r.ok) return null;
      const msgs = ((await r.json()).messages ?? []) as LiveMessage[];
      threadCache.set(key, msgs);
      if (threadCache.size > 40) threadCache.delete(threadCache.keys().next().value as string);
      return msgs;
    } catch { return null; } finally { inflight.delete(key); }
  })();
  inflight.set(key, job);
  return job;
}

type Act = 'read' | 'unread' | 'archive' | 'star' | 'unstar' | 'trash';
const UNDO_OF: Record<Act, string> = { archive: 'unarchive', trash: 'untrash', star: 'unstar', unstar: 'star', read: 'unread', unread: 'read' };
const DONE: Record<Act, string> = { archive: 'Archived', trash: 'Moved to Trash', star: 'Starred', unstar: 'Star removed', read: 'Marked read', unread: 'Marked unread' };
const ICON: Record<string, React.ReactNode> = {
  archive: <><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></>,
  mail: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>,
  open: <><path d="M3 10 12 4l9 6v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="m3 10 9 6 9-6" /></>,
  star: <path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" />,
  reply: <><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 6 6v3" /></>,
  tag: <><path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z" /><circle cx="8" cy="8" r="1.4" /></>,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></>,
};
function Ic({ n, size = 16, fill = false }: { n: keyof typeof ICON; size?: number; fill?: boolean }) {
  return <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'block' }}>{ICON[n]}</svg>;
}

export type ContactMatch = { kind: 'deal' | 'contact'; id: string; label: string; sub?: string; phone?: string; company?: string; role?: string; tags?: string[]; touched?: string } | null;

type Props = {
  box: 'inbox' | 'sent';
  isMobile: boolean;
  /** Phones: told when a conversation is open, so the page can drop its tabs and give the message the whole screen. */
  onReading?: (reading: boolean) => void;
  contactFor: (email: string) => ContactMatch;
  searchPeople: (q: string) => Array<{ name: string; email: string; sub?: string }>;
  onOpenDeal: (id: string) => void;
  onOpenContact: (id: string) => void;
  onReply: (m: LiveMessage, threadId: string, all: boolean, account: string | null, draftHtml?: string) => void;
  onForward: (m: LiveMessage, threadId: string, account: string | null) => void;
  onNewCompose: () => void;
  onQuickReply: (m: LiveMessage, threadId: string, all: boolean, text: string) => Promise<boolean>;
  onCreateDeal: (contactId: string, subject: string) => void;
  teammates: Array<{ id: string; name: string }>;
  notify: (msg: string) => void;
  onAddContact: (email: string, name: string) => Promise<boolean>;
};

function Avatar({ name, email, size = 36, warm = false }: { name: string; email: string; size?: number; warm?: boolean }) {
  return <div aria-hidden style={{ width: size, height: size, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: size * 0.36, fontWeight: 700, color: '#fff', background: warm ? '#c9922c' : colorFor(email || name) }}>{initials(name || email)}</div>;
}

// Pick (or create) Gmail labels for a conversation — or for everything you've ticked.
function LabelMenu({ labels, current, onToggle, onCreate, buttonStyle, align = 'right', text }: {
  labels: GLabel[]; current: Set<string>; onToggle: (id: string, on: boolean) => void; onCreate: (name: string) => Promise<GLabel | null>;
  buttonStyle: React.CSSProperties; align?: 'left' | 'right'; text?: string;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const n = name.trim(); if (!n || busy) return;
    setBusy(true);
    try { const l = await onCreate(n); if (l) { setName(''); onToggle(l.id, true); } } finally { setBusy(false); }
  };
  return (
    <div style={{ position: 'relative' }}>
      <button type="button" title="Label" aria-label="Label" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)} style={buttonStyle}><Ic n="tag" />{text}</button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 29 }} />
          <div role="menu" style={{ position: 'absolute', [align]: 0, top: 'calc(100% + 4px)', zIndex: 30, width: 250, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.16)', overflow: 'hidden', color: 'var(--k-111)' }}>
            <div style={{ padding: '7px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)' }}>Label as…</div>
            <div style={{ maxHeight: 240, overflowY: 'auto' }}>
              {labels.length === 0 && <div style={{ padding: '10px 12px', fontSize: 13, color: 'var(--k-9ca3af)' }}>No labels yet — make one below.</div>}
              {labels.map(l => (
                <button key={l.id} type="button" role="menuitemcheckbox" aria-checked={current.has(l.id)} onClick={() => onToggle(l.id, !current.has(l.id))}
                  style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '8px 12px', border: 'none', borderTop: '1px solid var(--k-f0f0f0)', background: 'none', cursor: 'pointer', fontSize: 13.5, color: 'var(--k-111)', fontFamily: "'DM Sans',sans-serif", textAlign: 'left' }}>
                  <span aria-hidden style={{ width: 10, height: 10, borderRadius: 3, flexShrink: 0, background: l.bg ?? '#9ca3af' }} />
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: current.has(l.id) ? 700 : 500 }}>{l.name}</span>
                  {current.has(l.id) && <span aria-hidden style={{ color: '#c9922c', fontWeight: 800 }}>✓</span>}
                </button>
              ))}
            </div>
            <form onSubmit={e => { e.preventDefault(); void add(); }} style={{ display: 'flex', gap: 6, padding: 8, borderTop: '1px solid var(--k-e5e7eb)', background: 'var(--k-fafafa)' }}>
              <input value={name} onChange={e => setName(e.target.value)} placeholder="New label" aria-label="New label name" maxLength={60}
                style={{ flex: 1, minWidth: 0, height: 30, padding: '0 8px', borderRadius: 6, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-111)', fontSize: 13 }} />
              <button type="submit" disabled={busy || !name.trim()} style={{ padding: '0 10px', borderRadius: 6, border: 'none', background: '#c9922c', color: '#fff', fontWeight: 700, fontSize: 12.5, cursor: 'pointer', opacity: busy || !name.trim() ? 0.5 : 1 }}>Add</button>
            </form>
          </div>
        </>
      )}
    </div>
  );
}

export default function GmailMailbox(p: Props) {
  const [filter, setFilter] = useState<'all' | 'unread' | 'files' | 'starred'>('all');
  const [who, setWho] = useState<'all' | 'deals' | 'contacts' | 'other'>('all'); // triage by who it is from / to
  const contactsOnly = who !== 'all';
  const [labels, setLabels] = useState<GLabel[]>([]);
  const [labelId, setLabelId] = useState('');
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [accounts, setAccounts] = useState<string[]>([]);
  const [account, setAccount] = useState<string | null>(null); // the mailbox you picked (null = your first)
  const [self, setSelf] = useState<string | null>(null);       // whose mailbox is being shown (to label your own messages "Me")
  const [connected, setConnected] = useState(true);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [open, setOpenThread] = useState<ThreadSummary | null>(null);
  const [wide, setWide] = useState(false);
  const [canModify, setCanModify] = useState<boolean | null>(null); // null = not known yet
  const [reconnect, setReconnect] = useState<string | null>(null);
  const [hideBanner, setHideBanner] = useState(true);
  const [toast, setToast] = useState<{ msg: string; undo?: () => void } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setOpened(loadOpened()); }, []);
  useEffect(() => { try { setHideBanner(Date.now() - Number(localStorage.getItem('crm-gmail-modify-banner') ?? 0) < 3 * 86_400_000); } catch { setHideBanner(false); } }, []);
  // Two panes only when there is room for both.
  useEffect(() => {
    const on = () => setWide(!p.isMobile && window.innerWidth >= 1180);
    on(); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on);
  }, [p.isMobile]);

  const build = useCallback((pageToken?: string) => {
    const sp = new URLSearchParams({ box: p.box });
    if (filter !== 'all') sp.set('filter', filter);
    if (term) sp.set('q', term);
    if (account) sp.set('account', account);
    if (labelId) sp.set('labelId', labelId);
    if (pageToken) sp.set('pageToken', pageToken);
    return `/api/gmail/mailbox?${sp}`;
  }, [p.box, filter, term, account, labelId]);

  const cacheKey = `${p.box}|${filter}|${term}|${account ?? ''}|${labelId}`;
  const load = useCallback(async (silent = false) => {
    setErr('');
    const cached = listCache.get(cacheKey) ?? readStoredList(cacheKey);
    if (cached && !silent) { setThreads(cached.threads); setNext(cached.next); setAccounts(cached.accounts); } // instant paint, refresh below
    else if (!silent) setThreads(null);
    try {
      const r = await fetch(build());
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { if (!cached) { setErr(j.error ?? 'Could not load your mail.'); setThreads([]); } return; }
      setConnected(j.connected !== false); setAccounts(j.accounts ?? []); if (j.account) setSelf(j.account);
      if (Array.isArray(j.labels)) setLabels(j.labels as GLabel[]);
      if (typeof j.canModify === 'boolean') setCanModify(j.canModify); if (j.reconnect) setReconnect(j.reconnect);
      const fresh = (j.threads ?? []) as ThreadSummary[];
      const entry = { threads: fresh, next: j.next ?? null, accounts: j.accounts ?? [], account: j.account ?? account };
      listCache.set(cacheKey, entry); storeList(cacheKey, entry);
      setThreads(fresh); setNext(j.next ?? null);
    } catch { if (!cached) { setErr('Could not reach Gmail — check your connection.'); setThreads([]); } }
  }, [build, account, cacheKey]);

  useEffect(() => { setOpenThread(null); setFilter(f => (p.box === 'sent' && f === 'unread' ? 'all' : f)); }, [p.box]);

  const onReadingRef = useRef(p.onReading); onReadingRef.current = p.onReading;
  useEffect(() => { onReadingRef.current?.(!!open); return () => onReadingRef.current?.(false); }, [open]);

  // Phones: the back swipe / back button closes the open conversation and returns to the list instead of leaving the CRM.
  // The history entry keeps Next.js's own state (it reloads the page on a back step it doesn't recognise).
  const readerPushed = useRef(false);
  useEffect(() => {
    if (!p.isMobile) return;
    if (open && !readerPushed.current) { readerPushed.current = true; window.history.pushState({ ...(window.history.state ?? {}), crmMail: open.id }, ''); }
    else if (!open && readerPushed.current) { readerPushed.current = false; if (window.history.state?.crmMail) window.history.back(); }
  }, [open, p.isMobile]);
  useEffect(() => {
    if (!p.isMobile) return;
    const onPop = () => { if (readerPushed.current && !window.history.state?.crmMail) { readerPushed.current = false; setOpenThread(null); } }; // only when OUR entry was popped (a compose sheet over the reader pops its own)
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [p.isMobile]);
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 350); return () => clearTimeout(t); }, [q]);
  useEffect(() => { void load(); }, [load]);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => { setRefreshing(true); try { await load(true); } finally { setRefreshing(false); } };

  // A quiet check every 2 minutes: if newer conversations arrived, offer to show them (never reshuffles the list under you).
  const [fresh, setFresh] = useState(0);
  const topIds = useRef<string[]>([]);
  useEffect(() => { topIds.current = (threads ?? []).slice(0, 25).map(t => `${t.id}:${t.date}`); setFresh(0); }, [threads]);
  useEffect(() => {
    const tick = async () => {
      if (document.visibilityState !== 'visible' || !topIds.current.length) return;
      try {
        const j = await (await fetch(build())).json();
        const have = new Set(topIds.current);
        const n = ((j.threads ?? []) as ThreadSummary[]).filter(t => !have.has(`${t.id}:${t.date}`)).length;
        if (n > 0) setFresh(n);
      } catch { /* try again next time */ }
    };
    const t = setInterval(tick, 2 * 60_000);
    // Coming back to the app (a phone is backgrounded all day) checks at once instead of waiting out the timer.
    const back = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', back); window.addEventListener('pageshow', back);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', back); window.removeEventListener('pageshow', back); };
  }, [build]);

  // Phones: pull the list down from the top to refresh it (the home-screen app has no browser pull-to-refresh).
  const [pull, setPull] = useState(0);
  const refreshRef = useRef(refresh); refreshRef.current = refresh;
  useEffect(() => {
    if (!p.isMobile) return;
    let y0 = 0, scroller: HTMLElement | null = null, live = false, dist = 0;
    const scrollerOf = (el: HTMLElement | null) => { for (let n = el; n; n = n.parentElement) { const oy = getComputedStyle(n).overflowY; if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n; } return document.scrollingElement as HTMLElement | null; };
    const start = (e: TouchEvent) => {
      const el = e.target as HTMLElement | null; dist = 0; live = false;
      if (e.touches.length !== 1 || !el?.closest?.('.gm-list')) return;
      scroller = scrollerOf(el); if (!scroller || scroller.scrollTop > 0) return;
      y0 = e.touches[0].clientY; live = true;
    };
    const move = (e: TouchEvent) => {
      if (!live) return;
      const dy = e.touches[0].clientY - y0;
      if (dy <= 0 || (scroller && scroller.scrollTop > 0)) { dist = 0; setPull(0); return; }
      dist = dy; setPull(Math.min(dy, 110));
    };
    const end = () => { if (live && dist > 80) void refreshRef.current(); live = false; dist = 0; setPull(0); };
    document.addEventListener('touchstart', start, { passive: true }); document.addEventListener('touchmove', move, { passive: true });
    document.addEventListener('touchend', end); document.addEventListener('touchcancel', end);
    return () => { document.removeEventListener('touchstart', start); document.removeEventListener('touchmove', move); document.removeEventListener('touchend', end); document.removeEventListener('touchcancel', end); };
  }, [p.isMobile]);

  const [tracking, setTracking] = useState<Map<string, Track>>(() => new Map());
  useEffect(() => {
    const ids = (threads ?? []).map(t => t.id).filter(id => !tracking.has(id));
    if (!ids.length) return;
    let live = true;
    (async () => {
      const got = new Map<string, Track>(ids.map(id => [id, { tracked: false, opens: 0, opened: false, first: null, last: null }]));
      for (let i = 0; i < ids.length; i += 60) {
        const { data } = await supabase.from('crm_deal_emails').select('gmail_thread_id,opened_at,last_opened_at,open_count,tracked').in('gmail_thread_id', ids.slice(i, i + 60)).eq('direction', 'sent').eq('tracked', true);
        for (const r of (data ?? []) as Array<{ gmail_thread_id: string; opened_at: string | null; last_opened_at: string | null; open_count: number | null }>) {
          const t = got.get(r.gmail_thread_id); if (!t) continue;
          t.tracked = true; t.opens += r.open_count ?? (r.opened_at ? 1 : 0); t.opened = t.opened || !!r.opened_at;
          if (r.opened_at && (!t.first || r.opened_at < t.first)) t.first = r.opened_at;
          const lo = r.last_opened_at ?? r.opened_at; if (lo && (!t.last || lo > t.last)) t.last = lo;
        }
      }
      if (live) setTracking(prev => { const n = new Map(prev); got.forEach((v, k) => n.set(k, v)); return n; });
    })().catch(() => {});
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads]);

  const more = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const j = await (await fetch(build(next))).json();
      setThreads(prev => [...(prev ?? []), ...(j.threads ?? [])]); setNext(j.next ?? null);
    } finally { setLoadingMore(false); }
  };

  const keyOf = (t: ThreadSummary) => `${t.id}:${t.date}`;
  const isUnread = (t: ThreadSummary) => t.unread && !opened.has(keyOf(t));
  const otherOf = useCallback((t: ThreadSummary) => parseAddr(p.box === 'sent' ? t.to : t.from), [p.box]);
  const openThread = (t: ThreadSummary) => {
    setOpenThread(t);
    if (canModify && t.unread) void act(t, 'read', true); // also clears it in Gmail itself (and the sidebar badge)
    setOpened(prev => { const n = new Set(prev); n.add(keyOf(t)); try { localStorage.setItem(OPENED_KEY, JSON.stringify([...n].slice(-3000))); } catch { /* ignore */ } return n; });
  };

  const flash = (msg: string, undo?: () => void) => { setToast({ msg, undo }); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(null), 7000); };
  const send = async (id: string, action: string, quiet = false): Promise<boolean> => {
    try {
      const r = await fetch('/api/gmail/modify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, action, account: account ?? self ?? undefined }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { window.dispatchEvent(new Event('crm-gmail-changed')); return true; }
      if (j.needsScope) setCanModify(false);
      if (!quiet) p.notify(j.error ?? 'Could not change that conversation.');
    } catch { if (!quiet) p.notify('Could not reach Gmail — try again.'); }
    return false;
  };
  // Optimistic: the list changes at once, Gmail is updated behind it, and a failure puts everything back.
  const act = async (t: ThreadSummary, action: Act, silent = false) => {
    if (canModify === false) { p.notify('Allow the CRM to change your Gmail first — see the note above the list.'); return; }
    const before = threads;
    const removing = action === 'archive' || action === 'trash';
    if (removing) setThreads(prev => (prev ?? []).filter(x => x.id !== t.id));
    else setThreads(prev => (prev ?? []).map(x => x.id !== t.id ? x : { ...x, ...(action === 'read' ? { unread: false } : action === 'unread' ? { unread: true } : action === 'star' ? { starred: true } : { starred: false }) }));
    if (action === 'unread') setOpened(prev => { const n = new Set(prev); n.delete(keyOf(t)); try { localStorage.setItem(OPENED_KEY, JSON.stringify([...n].slice(-3000))); } catch { /* ignore */ } return n; });
    clearListCache();
    if (!(await send(t.id, action))) { setThreads(before); return; }
    if (silent) return;
    flash(DONE[action], removing ? () => { setThreads(before); clearListCache(); void send(t.id, UNDO_OF[action]); setToast(null); } : undefined);
  };

  // Labels: optimistic toggle on one conversation, create a new one, or add one to everything ticked.
  const labelThread = async (t: ThreadSummary, id: string, on: boolean) => {
    if (canModify === false) { p.notify('Allow the CRM to change your Gmail first — see the note above the list.'); return; }
    const before = threads;
    setThreads(prev => (prev ?? []).map(x => x.id !== t.id ? x : { ...x, labels: on ? [...new Set([...(x.labels ?? []), id])] : (x.labels ?? []).filter(l => l !== id) }));
    clearListCache();
    if (!(await send(t.id, `${on ? 'label' : 'unlabel'}:${id}`))) setThreads(before);
  };
  const createLabel = async (name: string): Promise<GLabel | null> => {
    try {
      const r = await fetch('/api/gmail/labels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, account: account ?? self ?? undefined }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { if (j.needsScope) setCanModify(false); p.notify(j.error ?? 'Could not create the label.'); return null; }
      setLabels(prev => [...prev.filter(x => x.id !== j.label.id), j.label as GLabel].sort((a, b) => a.name.localeCompare(b.name)));
      return j.label as GLabel;
    } catch { p.notify('Could not reach Gmail — try again.'); return null; }
  };
  const [asThreads, setAsThreads] = useState(false); // Files chip: show conversations that have files instead of the file list
  const [noReply, setNoReply] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);   // the "More filters" popover
  const [waiting, setWaiting] = useState(false); // Inbox: a person/deal in the CRM wrote last and you haven't answered
  // AI inbox sort: each conversation gets reply / fyi / junk (kept per conversation + latest message, so a new message re-sorts it).
  const TRIAGE_KEY = 'crm-gmail-triage';
  type Tri = { c: 'reply' | 'fyi' | 'junk'; why: string };
  const [triage, setTriage] = useState<Map<string, Tri>>(() => { try { return new Map(Object.entries(JSON.parse(localStorage.getItem('crm-gmail-triage') ?? '{}') as Record<string, Tri>)); } catch { return new Map(); } });
  const [sorting, setSorting] = useState(false);
  const [triF, setTriF] = useState(false); // show only "needs a reply"
  // Senders you said are not junk (this browser): their "likely junk" tag becomes FYI and "Select junk" skips them.
  const KEEP_KEY = 'crm-gmail-triage-keep';
  const [keep, setKeep] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem('crm-gmail-triage-keep') ?? '[]') as string[]); } catch { return new Set(); } });
  const keepSender = (email: string) => setKeep(prev => { const n = new Set(prev).add(email.toLowerCase()); try { localStorage.setItem(KEEP_KEY, JSON.stringify([...n].slice(-300))); } catch { /* ignore */ } return n; });
  // Cheap warning from what the list already has (sender, subject, snippet); the reader does the full check.
  const sus = (t: ThreadSummary) => {
    if (t.lastMine || p.box !== 'inbox') return null;
    const r = assessEmail({ from: t.from, subject: t.subject, text: decodeSnippet(t.snippet), teamNames: p.teammates.map(m => m.name) });
    return looksSuspicious(r) ? r : null;
  };
  const triOf = (t: ThreadSummary): Tri | undefined => {
    const x = triage.get(triKey(t));
    return x && x.c === 'junk' && keep.has(otherOf(t).email.toLowerCase()) ? { c: 'fyi', why: 'you marked this sender not junk' } : x;
  };
  const triKey = (t: ThreadSummary) => `${t.id}:${t.date}`;
  const sortInbox = async () => {
    const todo = (threads ?? []).filter(t => !t.lastMine && !triage.has(triKey(t))).slice(0, 40);
    if (!todo.length) { p.notify((threads ?? []).length ? 'Everything loaded is already sorted.' : 'Nothing to sort yet.'); return; }
    setSorting(true);
    try {
      const r = await fetch('/api/crm/email-triage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threads: todo.map(t => {
        const a = otherOf(t), m = a.email ? p.contactFor(a.email) : null;
        return { id: t.id, from: a.name ? `${a.name} <${a.email}>` : a.email, subject: t.subject, snippet: decodeSnippet(t.snippet), ageDays: ageDays(t.date), unread: t.unread, known: m ? [m.role || (m.kind === 'deal' ? 'Deal' : 'Contact'), m.label].filter(Boolean).join(' · ') : undefined };
      }) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { p.notify(j.error ?? 'Could not sort your inbox — try again.'); return; }
      const byId = new Map(todo.map(t => [t.id, t] as const));
      const next = new Map(triage);
      for (const x of (j.results ?? []) as Array<{ id: string; c: Tri['c']; why: string }>) { const t = byId.get(x.id); if (t) next.set(triKey(t), { c: x.c, why: x.why }); }
      setTriage(next);
      try { localStorage.setItem(TRIAGE_KEY, JSON.stringify(Object.fromEntries([...next].slice(-400)))); } catch { /* ignore */ }
      const n = (c: Tri['c']) => todo.filter(t => next.get(triKey(t))?.c === c).length;
      p.notify(`Sorted ${todo.length}: ${n('reply')} need a reply, ${n('fyi')} FYI, ${n('junk')} likely junk`);
    } catch { p.notify('Could not reach the assistant — try again.'); }
    finally { setSorting(false); }
  };
  const [trackF, setTrackF] = useState<'all' | 'opened' | 'unopened'>('all'); // Sent: did the recipient open it (CRM tracking)
  const [sugOpen, setSugOpen] = useState(false);
  const [hist, setHist] = useState<{ saved: string[]; recent: string[] }>({ saved: [], recent: [] });
  useEffect(() => { try { const v = JSON.parse(localStorage.getItem('crm-gmail-searches') ?? '{}'); setHist({ saved: Array.isArray(v.saved) ? v.saved.slice(0, 12) : [], recent: Array.isArray(v.recent) ? v.recent.slice(0, 6) : [] }); } catch { /* none yet */ } }, []);
  const putHist = (next: { saved: string[]; recent: string[] }) => { setHist(next); try { localStorage.setItem('crm-gmail-searches', JSON.stringify(next)); } catch { /* ignore */ } };
  useEffect(() => { // a search that has run (debounced) joins "Recent"
    if (term.length < 3) return;
    setHist(prev => { const next = { ...prev, recent: [term, ...prev.recent.filter(x => x !== term)].slice(0, 6) }; try { localStorage.setItem('crm-gmail-searches', JSON.stringify(next)); } catch { /* ignore */ } return next; });
  }, [term]);
  const [help, setHelp] = useState(false);
  const sugs = useMemo(() => (/[:"(]/.test(q) ? [] : p.searchPeople(q)), [q, p]);
  // Everything except the Sent-only filters, so copies sent together can be folded into one row before "Opened / Not opened / No reply" apply to them.
  const baseList = useMemo(() => {
    let list = threads ?? [];
    if (who !== 'all') list = list.filter(t => { const a = otherOf(t), m = a.email ? p.contactFor(a.email) : null; return who === 'deals' ? m?.kind === 'deal' : who === 'contacts' ? !!m : !m; });
    if (triF) list = list.filter(t => triOf(t)?.c === 'reply');
    if (waiting) list = list.filter(t => { const a = otherOf(t); return !t.lastMine && ageDays(t.date) >= 1 && ageDays(t.date) <= 30 && !!(a.email && p.contactFor(a.email)); });
    return list;
  }, [threads, who, waiting, triF, triage, otherOf, p]);

  // Sent with "See who opens it": every person gets their OWN copy, which lands in Sent as one row per person, and sending it
  // twice doubles that. lib/sent-groups folds the copies (and repeat sends of the same email) into ONE row.
  const sentGroup = useMemo(() => {
    if (p.box !== 'sent') return new Map<string, SentGroup<ThreadSummary>>();
    return groupSends(baseList, t => !!tracking.get(t.id)?.tracked, otherOf);
  }, [baseList, tracking, p.box, otherOf]);
  const unitOf = useCallback((t: ThreadSummary) => sentGroup.get(t.id)?.all ?? [t], [sentGroup]);
  const unitNoReply = (u: ThreadSummary[]) => u.every(x => x.lastMine) && ageDays(Math.max(...u.map(x => x.date))) >= 3;
  const unitOpened = useCallback((u: ThreadSummary[]) => u.some(x => tracking.get(x.id)?.opened), [tracking]);
  const unitTracked = useCallback((u: ThreadSummary[]) => u.some(x => tracking.get(x.id)?.tracked), [tracking]);

  const visible = useMemo(() => {
    let list = baseList;
    if (p.box === 'sent') {
      if (noReply) list = list.filter(t => unitNoReply(unitOf(t)));
      if (trackF !== 'all') list = list.filter(t => { const u = unitOf(t); return trackF === 'opened' ? unitOpened(u) : !unitOpened(u) && unitTracked(u); });
    } else if (noReply) list = list.filter(t => t.lastMine && ageDays(t.date) >= 3);
    return list;
  }, [baseList, p.box, noReply, trackF, unitOf, unitOpened, unitTracked]);

  // One entry per row on Sent (a group counts once): the numbers on the filter chips and the overview.
  const sentUnits = useMemo(() => {
    if (p.box !== 'sent') return [] as ThreadSummary[][];
    const seen = new Set<string>(), out: ThreadSummary[][] = [];
    for (const t of baseList) { const g = sentGroup.get(t.id); if (g) { if (seen.has(g.gid)) continue; seen.add(g.gid); out.push(g.all); } else out.push([t]); }
    return out;
  }, [baseList, sentGroup, p.box]);
  const sentCounts = useMemo(() => ({
    tracked: sentUnits.filter(unitTracked).length,
    opened: sentUnits.filter(unitOpened).length,
    unopened: sentUnits.filter(u => !unitOpened(u) && unitTracked(u)).length,
    waiting: sentUnits.filter(unitNoReply).length,
  }), [sentUnits, unitOpened, unitTracked]);
  // Day headings sit above the first row of each day; a folded group counts once, at its newest send.
  const dayHeaders = useMemo(() => {
    const m = new Map<string, boolean>();
    let prev = '';
    for (const t of visible) { const g = sentGroup.get(t.id); if (g && g.lead.id !== t.id) continue; const l = groupLabel(g ? g.sends[0].at : t.shownAt ?? t.date); m.set(t.id, l !== prev); prev = l; }
    return m;
  }, [visible, sentGroup]);

  // The rows actually drawn: a folded group is one row, so j / k and "next conversation" skip its other copies.
  const rowsList = useMemo(() => visible.filter(t => { const g = sentGroup.get(t.id); return !g || g.lead.id === t.id; }), [visible, sentGroup]);

  // Bulk select: tick several conversations (shift-click for a range), then one action for all of them.
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const lp = useRef<{ t?: ReturnType<typeof setTimeout>; fired: boolean }>({ fired: false }); // phone: long-press a row to start selecting
  // phone: swipe a row — left archives (Sent: trash), right marks read / unread. Needs the Gmail "Allow" step like the buttons.
  const [swipe, setSwipe] = useState<{ id: string; dx: number } | null>(null);
  const sw = useRef<{ id: string; x: number; y: number; lock: 'h' | 'v' | null } | null>(null);
  const swipeEnd = (t: ThreadSummary) => {
    const s0 = sw.current; sw.current = null;
    const dx = swipe?.id === t.id ? swipe.dx : 0;
    setSwipe(null);
    if (!s0 || s0.lock !== 'h' || Math.abs(dx) < 90) return;
    lp.current.fired = true; setTimeout(() => { lp.current.fired = false; }, 80); // the lift of the finger must not also "open" the row
    if (dx < 0) void act(t, p.box === 'inbox' ? 'archive' : 'trash'); else void act(t, isUnread(t) ? 'read' : 'unread');
  };
  const lastTick = useRef<number>(-1);
  useEffect(() => { setSel(new Set()); lastTick.current = -1; }, [p.box, filter, term, account, who, noReply, waiting, trackF, labelId]);
  useEffect(() => { setAsThreads(false); }, [filter, p.box]);
  // Ticking a folded group ticks every copy of it, so Trash / Archive / Label act on the whole email, not one person's copy.
  const tickMany = (ids: string[]) => setSel(prev => { const n = new Set(prev); const on = !ids.every(x => prev.has(x)); for (const x of ids) { if (on) n.add(x); else n.delete(x); } return n; });
  const tick = (id: string, idx: number, range: boolean) => setSel(prev => {
    const n = new Set(prev);
    if (range && lastTick.current >= 0) { const [a, b] = [Math.min(lastTick.current, idx), Math.max(lastTick.current, idx)]; const on = !prev.has(id); for (const x of visible.slice(a, b + 1)) { if (on) n.add(x.id); else n.delete(x.id); } }
    else if (n.has(id)) n.delete(id); else n.add(id);
    lastTick.current = idx; return n;
  });
  const actOn = async (ids: string[], action: Act) => {
    if (canModify === false) { p.notify('Allow the CRM to change your Gmail first — see the note above the list.'); return; }
    const idSet = new Set(ids), before = threads, removing = action === 'archive' || action === 'trash';
    setSel(new Set());
    if (removing) setThreads(prev => (prev ?? []).filter(x => !idSet.has(x.id)));
    else setThreads(prev => (prev ?? []).map(x => !idSet.has(x.id) ? x : { ...x, ...(action === 'read' ? { unread: false } : action === 'unread' ? { unread: true } : action === 'star' ? { starred: true } : { starred: false }) }));
    if (action === 'unread') setOpened(prev => { const n = new Set(prev); for (const x of before ?? []) if (idSet.has(x.id)) n.delete(keyOf(x)); try { localStorage.setItem(OPENED_KEY, JSON.stringify([...n].slice(-3000))); } catch { /* ignore */ } return n; });
    clearListCache();
    const failed: string[] = []; let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => { while (i < ids.length) { const id = ids[i++]; if (!(await send(id, action, true))) failed.push(id); } }));
    window.dispatchEvent(new Event('crm-gmail-changed'));
    const okIds = ids.filter(x => !failed.includes(x));
    if (failed.length) { void load(true); p.notify(`${failed.length} of ${ids.length} could not be changed — they are back in the list.`); }
    if (!okIds.length) return;
    flash(`${DONE[action]} · ${okIds.length} conversation${okIds.length === 1 ? '' : 's'}`, removing ? () => { setThreads(before); clearListCache(); okIds.forEach(id => void send(id, UNDO_OF[action], true)); setToast(null); } : undefined);
  };
  const bulk = (action: Act) => actOn([...sel], action);
  const bulkLabel = async (id: string) => {
    const ids = [...sel], idSet = new Set(ids), name = labels.find(l => l.id === id)?.name ?? 'label';
    setThreads(prev => (prev ?? []).map(x => !idSet.has(x.id) ? x : { ...x, labels: [...new Set([...(x.labels ?? []), id])] }));
    clearListCache();
    const failed: string[] = []; let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => { while (i < ids.length) { const t = ids[i++]; if (!(await send(t, `label:${id}`, true))) failed.push(t); } }));
    if (failed.length) { void load(true); p.notify(`${failed.length} of ${ids.length} could not be labeled.`); }
    else flash(`Labeled “${name}” · ${ids.length} conversation${ids.length === 1 ? '' : 's'}`);
  };
  // A filter that only finds a few matches in what is loaded keeps reading older mail (a few pages at most) so it isn't empty by accident.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setHelp(false); return; }
      if (e.key !== '?' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault(); setHelp(v => !v);
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []);
  const autoPages = useRef(0);
  useEffect(() => { autoPages.current = 0; }, [p.box, filter, term, account, who, noReply, labelId]);
  useEffect(() => {
    if (!(contactsOnly || noReply || waiting) || !next || loadingMore || visible.length >= 8 || autoPages.current >= 6) return;
    autoPages.current += 1; void more();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [who, noReply, waiting, next, loadingMore, visible.length]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && sel.size) setSel(new Set()); };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, [sel.size]);

  // j / k step through the list, / jumps to search (two-pane only; the reader has its own r / a / f / Esc).
  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); return; }
      if (e.key === 'x' && open && canModify) { e.preventDefault(); const g = sentGroup.get(open.id); if (g) tickMany(g.all.map(x => x.id)); else tick(open.id, visible.findIndex(x => x.id === open.id), false); return; }
      if (e.key !== 'j' && e.key !== 'k') return;
      const i = open ? rowsList.findIndex(x => x.id === (sentGroup.get(open.id)?.lead.id ?? open.id)) : -1;
      const n = rowsList[e.key === 'j' ? Math.min(rowsList.length - 1, i + 1) : Math.max(0, i - 1)];
      if (n) { e.preventDefault(); openThread(n); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wide, open, visible, rowsList, sentGroup, canModify]);
  // z undoes the last archive / trash (while its "Undo" toast is up), like Gmail.
  useEffect(() => {
    if (!toast?.undo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'z' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault(); toast.undo?.();
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, [toast]);

  // Sent → Follow up in one click: reads the conversation, then opens Compose threaded onto it, addressed to who you wrote.
  const [following, setFollowing] = useState<string | null>(null);
  const followUp = async (t: ThreadSummary) => {
    setFollowing(t.id);
    try {
      const msgs = await loadThread(account, t.id, t.date);
      if (!msgs?.length) { p.notify('Could not open that conversation — try again.'); return; }
      p.onReply(msgs[msgs.length - 1], t.id, false, account);
    } finally { setFollowing(null); }
  };
  // Follow up on a whole chain (an email sent to several people): reply to the last email YOU sent in it, so it goes to everyone on it.
  const followUpChain = async (g: SentGroup<ThreadSummary>) => {
    setFollowing(g.lead.id);
    try {
      const lists = (await Promise.all(g.all.map(t => loadThread(account, t.id, t.date)))).filter((l): l is LiveMessage[] => !!l);
      if (!lists.length) { p.notify('Could not open that conversation — try again.'); return; }
      const meAddr = (self ?? account ?? '').toLowerCase();
      const merged = sortMsgs(mergeChain(lists, meAddr).msgs);
      const mine = [...merged].reverse().find(m => parseAddr(m.from).email.toLowerCase() === meAddr) ?? merged[merged.length - 1];
      p.onReply(mine, g.lead.id, false, account);
    } finally { setFollowing(null); }
  };
  // From the reader: after archiving/trashing, move on to the next conversation (like Gmail) or back to the list.
  const readerAct = (action: Act) => {
    if (!open) return;
    const g = sentGroup.get(open.id), removing = action === 'archive' || action === 'trash';
    const i = rowsList.findIndex(x => x.id === (g?.lead.id ?? open.id)), nxt = rowsList[i + 1] ?? rowsList[i - 1];
    if (g && removing) void actOn(g.all.map(x => x.id), action); // an email sent to several people goes (and comes back) as one
    else void act(open, action);
    if (action === 'archive' || action === 'trash') { if (wide && nxt) openThread(nxt); else setOpenThread(null); }
  };

  const chip = (on: boolean): React.CSSProperties => ({
    padding: p.isMobile ? '8px 14px' : '6px 12px', borderRadius: 999, fontSize: 13, fontWeight: 600, cursor: 'pointer',
    border: `1px solid ${on ? 'var(--chip-on-line, #111)' : 'var(--k-e5e7eb)'}`, background: on ? 'var(--chip-on-bg, #111)' : 'var(--k-fff)', color: on ? 'var(--chip-on-fg, #fff)' : 'var(--k-374151)',
    fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap',
  });

  const reader = (embedded: boolean) => open && (
    <ThreadReader key={open.id} t={(() => { const th = threads?.find(x => x.id === open.id) ?? open, g = p.box === 'sent' ? sentGroup.get(open.id) : undefined; return g ? { ...th, subject: g.subject } : th; })()} box={p.box} canModify={canModify === true} onAct={readerAct} labels={labels} onLabel={(id, on) => void labelThread(open, id, on)} onCreateLabel={createLabel} account={account} self={self ?? account} isMobile={p.isMobile} embedded={embedded} contactFor={p.contactFor} onOpenDeal={p.onOpenDeal} onOpenContact={p.onOpenContact}
      onReply={p.onReply} onQuickReply={p.onQuickReply} onCreateDeal={p.onCreateDeal} teammates={p.teammates} onForward={p.onForward} notify={p.notify} onAddContact={p.onAddContact} onBack={() => setOpenThread(null)}
      chain={p.box === 'sent' ? sentGroup.get(open.id)?.all : undefined} />
  );

  // Phone / narrow: the conversation replaces the list.
  if (open && !wide) return <div>{reader(false)}{toast && <div role="status" style={{ position: 'fixed', left: '50%', transform: 'translateX(-50%)', bottom: p.isMobile ? 84 : 24, zIndex: 80, display: 'flex', alignItems: 'center', gap: 14, padding: '10px 16px', background: '#111', color: '#fff', borderRadius: 10, fontSize: 13.5, fontWeight: 600 }}>{toast.msg}{toast.undo && <button type="button" onClick={toast.undo} style={{ border: 'none', background: 'none', color: '#e8b563', fontWeight: 800, cursor: 'pointer', fontSize: 13.5 }}>Undo</button>}</div>}</div>;

  const moreCount = (filter === 'files' ? 1 : 0) + (who !== 'all' ? 1 : 0) + (labelId ? 1 : 0);
  const isContactMail = (t: ThreadSummary) => { const e = otherOf(t).email; return !!(e && p.contactFor(e)); };
  const isWaitingOnYou = (t: ThreadSummary) => !t.lastMine && ageDays(t.date) >= 1 && ageDays(t.date) <= 30 && isContactMail(t);
  const waitingOnYouCount = p.box === 'inbox' ? (threads ?? []).filter(isWaitingOnYou).length : 0;
  const toolbar = (
    <div style={p.isMobile ? { marginBottom: 12 } : { marginBottom: 10, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
      {/* row 1: search first — it is what people reach for most — with refresh and shortcuts beside it */}
      <div style={p.isMobile ? { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 } : { display: 'contents' }}>
        <div style={{ position: 'relative', flex: p.isMobile ? '1 1 260px' : '1 1 230px', minWidth: p.isMobile ? 0 : 190 }}>
          <span aria-hidden style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--k-9ca3af)', fontSize: 14, pointerEvents: 'none' }}>⌕</span>
          <input ref={searchRef} value={q} onChange={e => { setQ(e.target.value); setSugOpen(true); }} onFocus={() => setSugOpen(true)} onBlur={() => setTimeout(() => setSugOpen(false), 150)}
            placeholder={p.isMobile ? 'Search mail or a name' : 'Search mail or a name  ( / )'} aria-label="Search Gmail" aria-autocomplete="list"
            style={{ width: '100%', boxSizing: 'border-box', height: p.isMobile ? 44 : 38, padding: '0 14px 0 36px', borderRadius: 10, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-111)', fontSize: 14 }} />
          {q.trim() && (
            <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => putHist({ ...hist, saved: hist.saved.includes(q.trim()) ? hist.saved.filter(x => x !== q.trim()) : [q.trim(), ...hist.saved].slice(0, 12) })}
              title={hist.saved.includes(q.trim()) ? 'Remove from saved searches' : 'Save this search'} aria-label="Save this search"
              style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', width: 26, height: 26, border: 'none', background: 'none', cursor: 'pointer', color: hist.saved.includes(q.trim()) ? '#c9922c' : 'var(--k-9ca3af)' }}><Ic n="star" size={16} fill={hist.saved.includes(q.trim())} /></button>
          )}
          {sugOpen && !q.trim() && (hist.saved.length > 0 || hist.recent.length > 0) && (
            <div role="listbox" aria-label="Saved and recent searches" style={{ position: 'absolute', left: 0, right: 0, top: 'calc(100% + 4px)', zIndex: 20, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.12)', overflow: 'hidden', minWidth: 240 }}>
              {([['★ Saved searches', hist.saved, true], ['Recent', hist.recent.filter(x => !hist.saved.includes(x)), false]] as Array<[string, string[], boolean]>).filter(([, list]) => list.length > 0).map(([title, list, isSaved]) => (
                <div key={title}>
                  <div style={{ padding: '6px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)' }}>{title}</div>
                  {list.map(x => (
                    <div key={x} role="option" aria-selected={false} onMouseDown={e => { e.preventDefault(); setQ(x); setSugOpen(false); }}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', cursor: 'pointer', borderTop: '1px solid var(--k-f0f0f0)', fontSize: 13.5, color: 'var(--k-111)' }}>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(() => { const m = x.match(/^\(from:(\S+) OR to:\S+\)$/); return m ? `Mail with ${m[1]}` : x; })()}</span>
                      <button type="button" aria-label={`Remove ${x}`} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); putHist(isSaved ? { ...hist, saved: hist.saved.filter(y => y !== x) } : { ...hist, recent: hist.recent.filter(y => y !== x) }); }}
                        style={{ border: 'none', background: 'none', color: 'var(--k-9ca3af)', cursor: 'pointer', fontSize: 14 }}>✕</button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {sugOpen && sugs.length > 0 && (
            <div role="listbox" aria-label="People in your CRM" style={{ position: 'absolute', left: 0, right: 0, top: 'calc(100% + 4px)', zIndex: 20, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.12)', overflow: 'hidden', minWidth: 240 }}>
              <div style={{ padding: '6px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)' }}>Mail with…</div>
              {sugs.map(g => (
                <div key={g.email} role="option" aria-selected={false} onMouseDown={e => { e.preventDefault(); setQ(`(from:${g.email} OR to:${g.email})`); setSugOpen(false); }}
                  style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 12px', cursor: 'pointer', borderTop: '1px solid var(--k-f0f0f0)' }}>
                  <Avatar name={g.name} email={g.email} size={26} warm />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--k-9ca3af)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.email}{g.sub ? ` · ${g.sub}` : ''}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        {accounts.length > 1 && (
          <select value={account ?? self ?? ''} onChange={e => setAccount(e.target.value)} aria-label="Gmail account"
            style={{ order: 9, height: p.isMobile ? 42 : 34, borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, padding: '0 8px' }}>
            {accounts.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        )}
        <button type="button" onClick={() => void refresh()} title="Refresh" aria-label="Refresh"
          style={{ order: 9, height: p.isMobile ? 42 : 34, width: p.isMobile ? 42 : 34, borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 15, cursor: 'pointer', opacity: refreshing ? 0.5 : 1 }}>{refreshing ? '…' : '↻'}</button>
        {!p.isMobile && <button type="button" onClick={() => setHelp(true)} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"
          style={{ order: 9, height: 34, width: 34, borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 15, cursor: 'pointer' }}>⌨</button>}
      </div>
      {/* row 2: the few filters people actually use; everything else sits under "More filters" */}
      <div style={p.isMobile ? { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'nowrap', overflowX: 'auto', paddingBottom: 2 } : { display: 'contents' }} className="crm-tabs-scroll">
        <button onClick={() => setFilter('all')} style={chip(filter === 'all')}>{p.box === 'inbox' ? 'All inbox' : 'All sent'}</button>
        {p.box === 'inbox' && <button onClick={() => setFilter('unread')} style={chip(filter === 'unread')}>Unread</button>}
        <button onClick={() => setFilter('starred')} style={chip(filter === 'starred')}>★ Starred</button>
        {p.box === 'inbox' && <button onClick={() => setWaiting(v => !v)} aria-pressed={waiting} title="People in your CRM who wrote in the last 30 days and haven’t had an answer from you (of what is loaded)" style={chip(waiting)}>↩ Waiting on you{waitingOnYouCount > 0 && <span style={{ marginLeft: 6, opacity: 0.7, fontWeight: 500 }}>{waitingOnYouCount}</span>}</button>}
        {p.box === 'inbox' && (() => {
          const need = (threads ?? []).filter(t => triOf(t)?.c === 'reply').length;
          return need > 0 ? <button type="button" onClick={() => setTriF(v => !v)} aria-pressed={triF} title="Conversations the assistant thinks are waiting on an answer from you" style={chip(triF)}>↩ Needs reply<span style={{ marginLeft: 6, opacity: 0.7, fontWeight: 500 }}>{need}</span></button> : null;
        })()}
        {p.box === 'sent' && <button onClick={() => setTrackF(v => (v === 'opened' ? 'all' : 'opened'))} aria-pressed={trackF === 'opened'} title="Sent from the CRM and the recipient opened it (of what is loaded)" style={chip(trackF === 'opened')}>👁 Opened{sentCounts.opened > 0 && <span style={{ marginLeft: 6, opacity: 0.7, fontWeight: 500 }}>{sentCounts.opened}</span>}</button>}
        {p.box === 'sent' && <button onClick={() => setTrackF(v => (v === 'unopened' ? 'all' : 'unopened'))} aria-pressed={trackF === 'unopened'} title="Sent from the CRM and not opened yet (of what is loaded)" style={chip(trackF === 'unopened')}>Not opened{sentCounts.unopened > 0 && <span style={{ marginLeft: 6, opacity: 0.7, fontWeight: 500 }}>{sentCounts.unopened}</span>}</button>}
        {p.box === 'sent' && <button onClick={() => setNoReply(v => !v)} aria-pressed={noReply} title="Conversations where you sent the last message 3+ days ago and nobody has answered (of what is loaded)" style={chip(noReply)}>⏳ No reply{sentCounts.waiting > 0 && <span style={{ marginLeft: 6, opacity: 0.7, fontWeight: 500 }}>{sentCounts.waiting}</span>}</button>}
        <span style={{ position: 'relative', flexShrink: 0 }}>
          <button type="button" onClick={() => setMoreOpen(v => !v)} aria-expanded={moreOpen} aria-haspopup="true" style={chip(moreOpen || moreCount > 0)}>More filters ▾{moreCount > 0 && <span style={{ marginLeft: 6, opacity: 0.8 }}>· {moreCount}</span>}</button>
          {moreOpen && (
            <>
              <div onClick={() => setMoreOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 30 }} />
              <div role="menu" style={{ position: 'absolute', left: 0, top: 'calc(100% + 6px)', zIndex: 31, width: 'min(330px, 86vw)', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, boxShadow: '0 12px 36px rgba(0,0,0,.18)', padding: 12 }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>Who it&rsquo;s from</div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
                  <button onClick={() => setWho(v => (v === 'deals' ? 'all' : 'deals'))} aria-pressed={who === 'deals'} title="People with a deal (of what is loaded)" style={chip(who === 'deals')}>💼 Deals</button>
                  <button onClick={() => setWho(v => (v === 'contacts' ? 'all' : 'contacts'))} aria-pressed={who === 'contacts'} title="Anyone who is in your CRM (of what is loaded)" style={chip(who === 'contacts')}>👤 Contacts</button>
                  <button onClick={() => setWho(v => (v === 'other' ? 'all' : 'other'))} aria-pressed={who === 'other'} title="People who are NOT in your CRM — newsletters, notices, strangers (of what is loaded)" style={chip(who === 'other')}>📭 Not in CRM</button>
                </div>
                <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>What&rsquo;s in it</div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: labels.length > 0 || p.box === 'inbox' ? 12 : 0 }}>
                  <button onClick={() => setFilter(f => (f === 'files' ? 'all' : 'files'))} style={chip(filter === 'files')}>📎 Has files</button>
                </div>
                {p.box === 'inbox' && (
                  <div style={{ marginBottom: labels.length > 0 ? 12 : 0 }}>
                    <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>Assistant</div>
                    <button type="button" disabled={sorting || !threads?.length} onClick={() => void sortInbox()} title="Let the assistant sort what is loaded into: needs a reply, FYI, likely junk. It only labels — nothing is archived or changed." style={chip(false)}>{sorting ? '✨ Sorting…' : '✨ Sort my inbox'}</button>
                  </div>
                )}
                {labels.length > 0 && (
                  <>
                    <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>Gmail label</div>
                    <select value={labelId} onChange={e => setLabelId(e.target.value)} aria-label="Show one Gmail label"
                      style={{ height: p.isMobile ? 40 : 34, width: '100%', borderRadius: 8, border: `1px solid ${labelId ? '#111' : 'var(--k-e5e7eb)'}`, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, fontWeight: 600, padding: '0 10px', fontFamily: "'DM Sans',sans-serif" }}>
                      <option value="">🏷 All labels</option>
                      {labels.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                  </>
                )}
                {moreCount > 0 && <button type="button" onClick={() => { setFilter('all'); setWho('all'); setLabelId(''); }} style={{ marginTop: 12, border: 'none', background: 'none', color: '#a06a12', fontWeight: 700, fontSize: 13, cursor: 'pointer', padding: 0, fontFamily: "'DM Sans',sans-serif" }}>Clear these filters</button>}
              </div>
            </>
          )}
        </span>
      </div>
    </div>
  );

  const list = (
    <>
      <style>{'.gm-chk{display:none;position:absolute;inset:0;align-items:center;justify-content:center}.gm-row:hover .gm-av,.gm-sel .gm-av{display:none}.gm-row:hover .gm-chk,.gm-sel .gm-chk{display:flex}.gm-acts{display:none}.gm-row:hover .gm-acts,.gm-row:focus-within .gm-acts{display:flex}@media (hover:none){.gm-acts{display:none!important}}'}</style>
      {canModify === false && reconnect && !hideBanner && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10, padding: '10px 12px', background: 'var(--k-fffbeb)', border: '1px solid var(--k-fde68a)', borderRadius: 10, fontSize: 13, color: 'var(--k-92400e)' }}>
          <span style={{ flex: '1 1 220px', minWidth: 0 }}><b>Work your Gmail from here.</b> Mark read, archive, star and trash without leaving the CRM — it needs your OK once.</span>
          <a href={reconnect} style={{ padding: '7px 14px', borderRadius: 8, background: '#c9922c', color: '#fff', fontWeight: 700, textDecoration: 'none', whiteSpace: 'nowrap' }}>Allow</a>
          <button type="button" aria-label="Not now" onClick={() => { setHideBanner(true); try { localStorage.setItem('crm-gmail-modify-banner', String(Date.now())); } catch { /* ignore */ } }}
            style={{ border: 'none', background: 'none', color: 'var(--k-92400e)', cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: "'DM Sans',sans-serif" }}>Not now</button>
        </div>
      )}
      {fresh > 0 && (
        <button type="button" onClick={() => void load(true)}
          style={{ width: '100%', marginBottom: 10, padding: '10px', border: '1px solid var(--k-fde68a)', background: 'var(--k-fdf6e8)', color: 'var(--k-92400e)', borderRadius: 10, fontSize: 13.5, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
          ↑ {fresh} new {fresh === 1 ? 'conversation' : 'conversations'} — show
        </button>
      )}
      {sel.size > 0 && (
        <div style={{ position: 'sticky', top: 0, zIndex: 5, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8, padding: '8px 10px', background: '#111', color: '#fff', borderRadius: 10, fontSize: 13, fontWeight: 600 }}>
          <span style={{ marginRight: 4 }}>{sel.size} selected</span>
          {sel.size < visible.length && <button type="button" onClick={() => setSel(new Set(visible.map(x => x.id)))} style={{ border: 'none', background: 'none', color: '#e8b563', cursor: 'pointer', fontSize: 13, fontWeight: 700, fontFamily: "'DM Sans',sans-serif" }}>All {visible.length}</button>}
          <span style={{ flex: 1 }} />
          {([p.box === 'inbox' ? ['archive', 'Archive', 'archive'] : null, ['read', 'Mark read', 'open'], ['unread', 'Mark unread', 'mail'], ['star', 'Star', 'star'], ['trash', 'Trash', 'trash']] as Array<[Act, string, string] | null>).filter((x): x is [Act, string, string] => !!x).map(([a2, label, icon]) => (
            <button key={a2} type="button" onClick={() => void bulk(a2)} title={label} aria-label={label}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 32, padding: 0, border: '1px solid #3a3a3f', borderRadius: 8, background: '#1c1c1f', color: '#fff', cursor: 'pointer', fontSize: 12.5, fontWeight: 600, fontFamily: "'DM Sans',sans-serif" }}><Ic n={icon as keyof typeof ICON} size={16} /></button>
          ))}
          <LabelMenu labels={labels} current={new Set()} onToggle={(id, on) => { if (on) void bulkLabel(id); }} onCreate={createLabel}
            buttonStyle={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 32, padding: 0, border: '1px solid #3a3a3f', borderRadius: 8, background: '#1c1c1f', color: '#fff', cursor: 'pointer' }} />
          <button type="button" onClick={() => setSel(new Set())} aria-label="Clear selection" title="Clear (Esc)" style={{ width: 32, height: 32, border: 'none', borderRadius: 8, background: 'none', color: '#bbb', cursor: 'pointer', fontSize: 16 }}>✕</button>
        </div>
      )}
      {p.box === 'sent' && p.isMobile && threads && threads.length > 0 && (
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', margin: '0 2px 10px', fontSize: 12.5, color: 'var(--k-6b7280)' }}>
          <span><b style={{ color: 'var(--k-111)' }}>{sentUnits.length}</b> emails loaded</span>
          {sentCounts.tracked > 0 && <span><b style={{ color: 'var(--k-065f46)' }}>{sentCounts.opened}</b> of {sentCounts.tracked} tracked opened ({Math.round((sentCounts.opened / sentCounts.tracked) * 100)}%)</span>}
          {sentCounts.waiting > 0 && <span><b style={{ color: 'var(--k-b45309)' }}>{sentCounts.waiting}</b> waiting on a reply</span>}
        </div>
      )}
      {p.box === 'inbox' && threads && threads.length > 0 && (() => {
        const rows = threads.map(t => triOf(t)).filter((x): x is Tri => !!x);
        if (!rows.length) return null;
        const c = (k: Tri['c']) => rows.filter(x => x.c === k).length, junkIds = threads.filter(t => triOf(t)?.c === 'junk').map(t => t.id);
        return (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', margin: '0 2px 10px', fontSize: 12.5, color: 'var(--k-6b7280)' }}>
            <span>✨ <b style={{ color: 'var(--k-92400e)' }}>{c('reply')}</b> reply</span>
            <span><b style={{ color: 'var(--k-374151)' }}>{c('fyi')}</b> FYI</span>
            <span><b style={{ color: 'var(--k-991b1b)' }}>{c('junk')}</b> junk</span>
            {junkIds.length > 0 && canModify !== false && <button type="button" onClick={() => { setSel(new Set(junkIds)); setTriF(false); }} title="Tick every conversation marked likely junk — you then choose Archive or leave them" style={{ border: '1px solid var(--k-d1d5db)', background: 'var(--k-fff)', color: 'var(--k-374151)', borderRadius: 10, padding: '2px 10px', fontSize: 12, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>Select junk</button>}
            <button type="button" onClick={() => { setTriage(new Map()); setTriF(false); try { localStorage.removeItem(TRIAGE_KEY); } catch { /* ignore */ } }} style={{ border: 'none', background: 'none', color: 'var(--k-9ca3af)', fontSize: 12, cursor: 'pointer', textDecoration: 'underline', fontFamily: "'DM Sans',sans-serif" }}>Clear</button>
          </div>
        );
      })()}
      {threads === null ? <><ListSkeleton /><SlowNote /></>
      : !connected ? <Empty title="Gmail isn’t connected" sub="Connect your Google account (bottom of the sidebar) and your mail shows up here." />
      : err ? <Empty title="Couldn’t load your mail" sub={err} retry={() => void load()} />
      : visible.length === 0 ? <Empty title={term || contactsOnly || filter !== 'all' ? 'Nothing matches' : p.box === 'inbox' ? 'You’re all caught up 🎉' : 'No sent mail yet'} sub={contactsOnly && threads.length ? 'None of the loaded conversations are with people in your CRM — try “Load older mail”.' : term ? 'Try different words, or clear a filter.' : filter !== 'all' ? 'Nothing matches this filter. Choose “All” to see everything.' : p.box === 'inbox' ? 'No new mail right now. Enjoy the quiet.' : 'Emails you send from the CRM or Gmail show up here.'} />
      : (
        <div className={`gm-list${sel.size ? ' gm-sel' : ''}`} style={p.isMobile ? { background: 'transparent' } : { background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 14, overflow: 'hidden', boxShadow: '0 1px 3px rgba(0,0,0,.05)' }}>
          {visible.map((t, i) => {
            const a = otherOf(t);
            const name = a.name || a.email || '(unknown)';
            const unread = isUnread(t);
            const match = a.email ? p.contactFor(a.email) : null;
            const selected = open?.id === t.id;
            // Desktop (Inbox and Sent): two-line rows. The status pills move up beside the time and the extra badge line goes away.
            const compact = !p.isMobile;
            const trk = tracking.get(t.id);
            const waitDays = p.box === 'sent' && t.lastMine && ageDays(t.date) >= 3 ? ageDays(t.date) : null;
            // Plain coloured text, no boxes: the row stays as quiet as a Gmail row and the status still reads at a glance.
            const miniText = (fg: string): React.CSSProperties => ({ fontSize: 11.5, fontWeight: 600, color: fg, whiteSpace: 'nowrap', lineHeight: '18px' });
            const tri = p.box === 'inbox' ? triOf(t) : undefined;
            const sc = p.box === 'inbox' ? sus(t) : null;
            const waitYou = p.box === 'inbox' && !t.lastMine && !!match && ageDays(t.date) >= 2 && ageDays(t.date) <= 30;
            const firstLabel = (t.labels ?? []).map(id => labels.find(x => x.id === id)).find(Boolean);
            const statusPills = compact ? (
              <span style={{ display: 'inline-flex', gap: 8, flexShrink: 0, alignItems: 'center' }}>
                {p.box === 'sent' && trk?.tracked && (trk.opened
                  ? <span title="Opened by the recipient (CRM open tracking)" style={miniText('var(--k-065f46)')}>👁 Opened{trk.opens > 1 ? ` ${trk.opens}×` : ''}</span>
                  : <span title="Not opened yet" style={miniText('var(--k-6b7280)')}>Not opened</span>)}
                {p.box === 'sent' && !t.lastMine && <span title="They wrote back" style={miniText('var(--k-1e40af)')}>↩{'\uFE0E'} Replied</span>}
                {waitDays !== null && <span title="You sent the last message and nobody has answered" style={miniText('var(--k-92400e)')}>⏳ {waitDays}d</span>}
                {sc && <span title={'Looks like a scam: ' + sc.reasons[0]} style={miniText('var(--k-991b1b)')}>⚠ Suspicious</span>}
                {tri?.c === 'junk' && <span title={`Assistant: ${tri.why || 'likely junk'}`} style={miniText('var(--k-991b1b)')}>🗑 Junk?</span>}
                {tri?.c === 'reply' && <span title={`Assistant: ${tri.why || 'needs a reply'}`} style={miniText('var(--k-92400e)')}>↩ Needs reply</span>}
                {tri?.c === 'fyi' && <span title={`Assistant: ${tri.why || 'FYI'}`} style={miniText('var(--k-6b7280)')}>FYI</span>}
                {waitYou && !tri && <span title="They wrote last and you haven't answered" style={miniText('var(--k-92400e)')}>↩ Waiting · {ageDays(t.date)}d</span>}
                {firstLabel && !tri && !sc && !waitYou && <span title={firstLabel.name} style={{ fontSize: 11.5, fontWeight: 600, padding: '0 8px', borderRadius: 10, background: firstLabel.bg ?? '#e5e7eb', color: firstLabel.fg ?? '#374151', whiteSpace: 'nowrap', lineHeight: '18px', maxWidth: 90, overflow: 'hidden', textOverflow: 'ellipsis' }}>{firstLabel.name.split('/').pop()}</span>}
              </span>
            ) : null;
            const gi = sentGroup.get(t.id);
            if (gi && gi.lead.id !== t.id) return null;   // another copy of an email already drawn as one group row
            const label = groupLabel(gi ? gi.sends[0].at : t.shownAt ?? t.date);
            const showHeader = dayHeaders.get(t.id) === true;
            const firstRow = dayHeaders.keys().next().value === t.id;
            const dayHdr = showHeader ? <div style={p.isMobile ? { padding: '14px 6px 8px', fontSize: 12, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: 'var(--k-9ca3af)' } : { padding: '7px 14px', fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)', borderTop: i ? '1px solid var(--k-f0f0f0)' : 'none', borderBottom: '1px solid var(--k-f0f0f0)' }}>{label}</div> : null;
            if (gi) {
              const ids = gi.all.map(x => x.id);
              return (
                <React.Fragment key={t.id}>{dayHdr}
                  <SentGroupCard g={gi} tracking={tracking} isMobile={p.isMobile} first={firstRow || showHeader} selected={!!open && ids.includes(open.id)} checked={ids.every(x => sel.has(x))} canTick={!!canModify}
                    preview={cleanPreview(decodeSnippet(gi.lead.snippet)).replace(/^Sent to .{0,400}? — reply to include everyone\.\s*/i, '')}
                    onOpen={() => { if (sel.size > 0 && canModify) { tickMany(ids); return; } openThread(gi.lead); }} onTick={() => tickMany(ids)} />
                </React.Fragment>
              );
            }
            return (
              <React.Fragment key={t.id}>
                {dayHdr}
                <div style={p.isMobile ? { position: 'relative', overflow: 'hidden', marginBottom: 10, borderRadius: 18, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', boxShadow: '0 1px 2px rgba(0,0,0,.05), 0 8px 18px rgba(0,0,0,.05)' } : { position: 'relative' }}>
                {p.isMobile && canModify && swipe?.id === t.id && swipe.dx !== 0 && (
                  <div aria-hidden style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: swipe.dx < 0 ? 'flex-end' : 'flex-start', padding: '0 22px', background: swipe.dx < 0 ? (p.box === 'inbox' ? '#b45309' : '#b91c1c') : '#2563eb', color: '#fff', fontWeight: 800, fontSize: 14, opacity: Math.min(1, Math.abs(swipe.dx) / 90) }}>
                    {swipe.dx < 0 ? (p.box === 'inbox' ? 'Archive' : 'Trash') : (isUnread(t) ? 'Mark read' : 'Mark unread')}
                  </div>
                )}
                <div role="button" tabIndex={0} className="gm-row"
                  onClick={() => { if (lp.current.fired) { lp.current.fired = false; return; } if (p.isMobile && canModify && sel.size > 0) { tick(t.id, i, false); return; } openThread(t); }}
                  onKeyDown={e => { if (e.key === 'Enter') openThread(t); }}
                  onTouchStart={e => { if (!p.isMobile || !canModify) return; sw.current = { id: t.id, x: e.touches[0].clientX, y: e.touches[0].clientY, lock: null }; lp.current.fired = false; clearTimeout(lp.current.t); lp.current.t = setTimeout(() => { lp.current.fired = true; tick(t.id, i, false); try { navigator.vibrate?.(15); } catch { /* not supported */ } }, 450); }}
                  onTouchMove={e => {
                    const s0 = sw.current;
                    if (!s0 || !p.isMobile || !canModify) { clearTimeout(lp.current.t); return; }
                    const tt = e.touches[0], dx = tt.clientX - s0.x, dy = tt.clientY - s0.y;
                    if (!s0.lock && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) { s0.lock = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v'; clearTimeout(lp.current.t); }
                    if (s0.lock === 'h') setSwipe({ id: t.id, dx: Math.max(-160, Math.min(160, dx)) });
                  }}
                  onTouchEnd={() => { clearTimeout(lp.current.t); swipeEnd(t); }} onTouchCancel={() => { clearTimeout(lp.current.t); sw.current = null; setSwipe(null); }}
                  onContextMenu={e => { if (p.isMobile) e.preventDefault(); }}
                  onMouseEnter={() => { if (!p.isMobile) void loadThread(account, t.id, t.date); }}
                  style={{ transform: swipe?.id === t.id ? `translateX(${swipe.dx}px)` : undefined, transition: swipe?.id === t.id ? 'none' : 'transform .18s', touchAction: p.isMobile && canModify ? 'pan-y' : undefined, position: 'relative', WebkitTouchCallout: p.isMobile ? 'none' : undefined, userSelect: p.isMobile ? 'none' : undefined, display: 'flex', gap: 12, alignItems: 'flex-start', padding: p.isMobile ? '14px' : '11px 14px', borderTop: !p.isMobile && !showHeader && !firstRow ? '1px solid var(--k-f0f0f0)' : 'none', cursor: 'pointer', borderLeft: `3px solid ${selected ? '#c9922c' : 'transparent'}`, background: sel.has(t.id) ? 'var(--k-fdf6e8)' : selected ? 'var(--k-fef9f0)' : unread ? 'var(--k-fffdf7)' : 'var(--k-fff)' }}>
                  <div style={{ position: 'relative', width: 36, height: 36, flexShrink: 0 }}>
                    <div className="gm-av"><Avatar name={name} email={a.email} warm={!!match} /></div>
                    {p.isMobile && sel.has(t.id) && <div aria-label="Selected" style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: '#c9922c', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, fontWeight: 800 }}>✓</div>}
                    {canModify && !p.isMobile && (
                      <div className="gm-chk" onClick={e => { e.stopPropagation(); tick(t.id, i, e.shiftKey); }} title="Select (shift-click for a range)">
                        <input type="checkbox" aria-label={`Select ${name}`} checked={sel.has(t.id)} onChange={() => {}} style={{ width: 18, height: 18, accentColor: '#c9922c', cursor: 'pointer' }} />
                      </div>
                    )}
                    {(!canModify || p.isMobile) && <style>{'.gm-row .gm-av{display:block!important}'}</style>}
                  </div>
                  {canModify && !p.isMobile && (
                    <div className="gm-acts" onClick={e => e.stopPropagation()} style={{ position: 'absolute', right: 8, top: 6, gap: 2, padding: 2, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, boxShadow: '0 1px 4px rgba(0,0,0,.08)' }}>
                      {compact && p.box === 'inbox' && triOf(t)?.c === 'junk' && a.email && <button type="button" onClick={() => { keepSender(a.email); p.notify(`${a.email} will no longer be tagged as junk here`); }} title="This sender is not junk — stop tagging them (this browser)"
                        style={{ height: 28, padding: '0 10px', display: 'inline-flex', alignItems: 'center', border: 'none', borderRadius: 6, background: 'none', cursor: 'pointer', color: 'var(--k-374151)', fontSize: 12.5, fontWeight: 700, fontFamily: "'DM Sans',sans-serif" }}>Not junk</button>}
                      {compact && waitDays !== null && <button type="button" disabled={following === t.id} onClick={() => void followUp(t)} title="Write a follow-up on this conversation"
                        style={{ height: 28, padding: '0 10px', display: 'inline-flex', alignItems: 'center', gap: 4, border: 'none', borderRadius: 6, background: 'none', cursor: 'pointer', color: 'var(--k-374151)', fontSize: 12.5, fontWeight: 700, fontFamily: "'DM Sans',sans-serif" }}><Ic n="reply" size={13} />{following === t.id ? 'Opening…' : 'Follow up'}</button>}
                      {([p.box === 'inbox' ? ['archive', 'Archive', 'archive'] : null, [unread ? 'read' : 'unread', unread ? 'Mark read' : 'Mark unread', unread ? 'open' : 'mail'], [t.starred ? 'unstar' : 'star', t.starred ? 'Remove star' : 'Star', 'star'], ['trash', 'Trash', 'trash']] as Array<[Act, string, string] | null>).filter((x): x is [Act, string, string] => !!x).map(([act2, label, icon]) => (
                        <button key={act2} type="button" title={label} aria-label={label} onClick={() => void act(t, act2)}
                          style={{ width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', borderRadius: 6, background: 'none', cursor: 'pointer', color: icon === 'star' && t.starred ? '#c9922c' : 'var(--k-6b7280)' }}><Ic n={icon as keyof typeof ICON} fill={icon === 'star' && t.starred} /></button>
                      ))}
                    </div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                      <span style={{ fontSize: 14, fontWeight: unread ? 800 : 600, color: unread ? 'var(--k-111)' : 'var(--k-374151)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>
                        {unread && <span aria-label="Unread" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: '#c9922c', marginRight: 6, verticalAlign: 'middle' }} />}
                        {compact && match && <span aria-label={match.kind === 'deal' ? 'Has a deal' : 'In your CRM'} title={match.kind === 'deal' ? `Deal · ${match.label}` : `${match.role || 'Contact'} · ${match.label}`} style={{ marginRight: 5, fontSize: 12 }}>{match.kind === 'deal' ? '💼' : '👤'}</span>}{p.box === 'sent' ? <span style={{ fontWeight: 500, color: 'var(--k-9ca3af)' }}>To: </span> : null}{name}
                        {t.count > 1 && <span style={{ fontWeight: 500, color: 'var(--k-9ca3af)' }}> {t.count}</span>}
                        {t.starred && <span aria-label="Starred" style={{ display: 'inline-block', marginLeft: 6, verticalAlign: 'middle', color: '#c9922c' }}><Ic n="star" size={13} fill /></span>}
                      </span>
                      {statusPills}
                      <span style={{ fontSize: 12, color: 'var(--k-9ca3af)', flexShrink: 0 }} title={whenLong(t.shownAt ?? t.date)}>{t.files && <span aria-label="Has attachments" title="Has attachments" style={{ marginRight: 5 }}>📎</span>}{when(t.shownAt ?? t.date)}</span>
                    </div>
                    {compact ? (
                      <div style={{ fontSize: 13.5, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--k-4b5563)' }}>
                        <span style={{ fontWeight: unread ? 700 : 600, color: unread ? 'var(--k-111)' : 'var(--k-374151)' }}>{t.subject}</span>
                        <span style={{ color: 'var(--k-9ca3af)' }}> — {cleanPreview(decodeSnippet(t.snippet))}</span>
                      </div>
                    ) : (<>
                    <div style={{ fontSize: 13.5, color: unread ? 'var(--k-111)' : 'var(--k-4b5563)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: unread ? 700 : 400 }}>{t.subject}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--k-9ca3af)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cleanPreview(decodeSnippet(t.snippet))}</div>
                    </>)}
                    {!compact && (!!sus(t) || match || !!triOf(t) || tracking.get(t.id)?.tracked || (t.labels?.length ?? 0) > 0 || (p.box === 'sent' && t.lastMine && ageDays(t.date) >= 3) || (p.box === 'inbox' && !t.lastMine && !!match && ageDays(t.date) >= 2 && ageDays(t.date) <= 30)) && (
                      <div style={{ marginTop: 4, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 11.5, fontWeight: 700 }}>
                        {sus(t) && <span title={'Looks like a scam: ' + sus(t)!.reasons[0]} style={{ color: 'var(--k-991b1b)', background: 'var(--k-fef2f2)', border: '1px solid #fca5a5', borderRadius: 10, padding: '0 8px' }}>⚠ Suspicious</span>}
                        {match && <span title="This sender is in your CRM" style={{ color: 'var(--k-a06a12)', background: 'var(--k-fdf6e9)', border: '1px solid var(--k-f0e2c4)', borderRadius: 10, padding: '0 8px', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{match.kind === 'deal' ? '💼 Deal' : `👤 ${match.role || 'Contact'}`}<span style={{ fontWeight: 500 }}> · {match.label}</span></span>}
                        {(() => { const tri = p.box === 'inbox' ? triOf(t) : undefined; if (!tri) return null;
                          const st = tri.c === 'reply' ? { color: 'var(--k-92400e)', background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)' } : tri.c === 'junk' ? { color: 'var(--k-991b1b)', background: 'var(--k-fef2f2)', border: '1px solid var(--k-fecaca)' } : { color: 'var(--k-6b7280)', background: 'var(--k-f3f4f6)', border: '1px solid var(--k-e5e7eb)' };
                          return <span title={`Assistant: ${tri.why || tri.c}`} style={{ ...st, borderRadius: 10, padding: '0 7px', fontWeight: 600 }}>{tri.c === 'reply' ? '↩ Needs reply' : tri.c === 'junk' ? '🗑 Likely junk' : 'FYI'}{tri.why ? <span style={{ fontWeight: 500, opacity: 0.8 }}> · {tri.why}</span> : null}</span>; })()}
                        {p.box === 'inbox' && triOf(t)?.c === 'junk' && a.email && <button type="button" onClick={e => { e.stopPropagation(); keepSender(a.email); p.notify(`${a.email} will no longer be tagged as junk here`); }} title="This sender is not junk — stop tagging them (this browser)" style={{ border: '1px solid var(--k-d1d5db)', background: 'var(--k-fff)', color: 'var(--k-374151)', borderRadius: 10, padding: '0 8px', fontSize: 11.5, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>Not junk</button>}
                        {(t.labels ?? []).slice(0, 2).map(id => { const l = labels.find(x => x.id === id); return l ? <span key={id} style={{ background: l.bg ?? '#e5e7eb', color: l.fg ?? '#374151', borderRadius: 4, padding: '0 6px', fontWeight: 600, maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name.split('/').pop()}</span> : null; })}
                        {(t.labels?.length ?? 0) > 2 && <span style={{ color: 'var(--k-9ca3af)' }}>+{(t.labels?.length ?? 0) - 2}</span>}
                        {p.box === 'inbox' && !t.lastMine && match && ageDays(t.date) >= 2 && ageDays(t.date) <= 30 && <span title="They wrote last and you haven't answered" style={{ color: 'var(--k-92400e)', background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)', borderRadius: 10, padding: '0 7px' }}>↩ Waiting on you · {ageDays(t.date)}d</span>}
                        {p.box === 'sent' && t.lastMine && ageDays(t.date) >= 3 && <span title="You sent the last message and nobody has answered" style={{ color: 'var(--k-92400e)', background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)', borderRadius: 10, padding: '0 7px' }}>⏳ No reply · {ageDays(t.date)}d</span>}
                        {p.box === 'sent' && t.lastMine && ageDays(t.date) >= 3 && <button type="button" disabled={following === t.id} onClick={e => { e.stopPropagation(); void followUp(t); }} title="Write a follow-up on this conversation"
                          style={{ border: '1px solid var(--k-d1d5db)', background: 'var(--k-fff)', color: 'var(--k-374151)', borderRadius: 10, padding: '0 8px', fontSize: 11.5, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif", display: 'inline-flex', alignItems: 'center', gap: 4 }}><Ic n="reply" size={12} />{following === t.id ? 'Opening…' : 'Follow up'}</button>}
                        {tracking.get(t.id)?.tracked && (tracking.get(t.id)!.opened
                          ? <span title="Opened by the recipient (CRM open tracking)" style={{ color: 'var(--k-065f46)', background: 'var(--k-d1fae5)', borderRadius: 10, padding: '0 7px' }}>👁 Opened{tracking.get(t.id)!.opens > 1 ? ` ${tracking.get(t.id)!.opens}×` : ''}</span>
                          : <span title="Not opened yet" style={{ color: 'var(--k-9ca3af)', background: 'var(--k-f3f4f6)', borderRadius: 10, padding: '0 7px', fontWeight: 600 }}>Not opened</span>)}
                      </div>
                    )}
                  </div>
                </div>
                </div>
              </React.Fragment>
            );
          })}
          {next && (
            <button type="button" onClick={() => void more()} disabled={loadingMore}
              style={{ width: '100%', padding: '13px', border: 'none', borderTop: '1px solid var(--k-f0f0f0)', background: 'var(--k-fafafa)', color: 'var(--k-374151)', fontSize: 13.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
              {loadingMore ? 'Loading…' : 'Load older mail'}
            </button>
          )}
        </div>
      )}
    </>
  );

  const helpEl = help && (
    <div role="dialog" aria-label="Keyboard shortcuts" onClick={() => setHelp(false)} style={{ position: 'fixed', inset: 0, zIndex: 1160, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: 'var(--k-fff)', borderRadius: 14, padding: '20px 24px', width: 'min(460px, 100%)', maxHeight: '86vh', overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--k-111)', flex: 1 }}>Keyboard shortcuts</div>
          <button type="button" onClick={() => setHelp(false)} aria-label="Close" style={{ border: 'none', background: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--k-6b7280)' }}>✕</button>
        </div>
        {([['Move through the list', 'j / k'], ['Open the conversation', 'Enter'], ['Search', '/'], ['Compose a new email', 'c'], ['Reply', 'r'], ['Reply all', 'a'], ['Forward', 'f'], ['Archive', 'e'], ['Move to Trash', '#'], ['Star / unstar', 's'], ['Mark unread', 'Shift + U'], ['Next / previous message in a conversation', 'n / p'], ['Expand / collapse all messages', 'o'], ['Select / unselect', 'x'], ['Undo the last archive or trash', 'z'], ['Back to the list', 'u'], ['Back / clear selection / close', 'Esc'], ['This list', '?']] as Array<[string, string]>).map(([what, keys]) => (
          <div key={what} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '7px 0', borderTop: '1px solid var(--k-f0f0f0)', fontSize: 14, color: 'var(--k-374151)' }}>
            <span>{what}</span><kbd style={{ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5, background: 'var(--k-f3f4f6)', border: '1px solid var(--k-e5e7eb)', borderRadius: 6, padding: '1px 8px', color: 'var(--k-111)', whiteSpace: 'nowrap' }}>{keys}</kbd>
          </div>
        ))}
        <div style={{ marginTop: 10, fontSize: 12, color: 'var(--k-9ca3af)' }}>Archive, trash and star need the Gmail “Allow” step. Tip: type a contact’s name in the search box to see all your mail with them.</div>
      </div>
    </div>
  );
  const toastEl = toast && (
    <div role="status" style={{ position: 'fixed', left: '50%', transform: 'translateX(-50%)', bottom: p.isMobile ? 84 : 24, zIndex: 80, display: 'flex', alignItems: 'center', gap: 14, padding: '10px 16px', background: '#111', color: '#fff', borderRadius: 10, boxShadow: '0 6px 24px rgba(0,0,0,.25)', fontSize: 13.5, fontWeight: 600, fontFamily: "'DM Sans',sans-serif" }}>
      {toast.msg}
      {toast.undo && <button type="button" onClick={toast.undo} style={{ border: 'none', background: 'none', color: '#e8b563', fontWeight: 800, cursor: 'pointer', fontSize: 13.5, fontFamily: "'DM Sans',sans-serif" }}>Undo</button>}
    </div>
  );
  const filesMode = filter === 'files' && !asThreads;
  const body = filesMode ? (
    <GmailFiles box={p.box} isMobile={p.isMobile} account={account} q={term} notify={p.notify} onShowThreads={() => setAsThreads(true)}
      onOpenThread={f => openThread({ id: f.threadId, subject: f.subject, snippet: '', from: f.from, to: '', date: f.date, unread: false, count: 1, files: true, starred: false, lastMine: false, labels: [] })} />
  ) : list;
  const pullEl = p.isMobile && (pull > 16 || refreshing) ? (
    <div role="status" aria-live="polite" style={{ position: 'fixed', top: 'calc(64px + env(safe-area-inset-top))', left: '50%', transform: 'translateX(-50%)', zIndex: 60, background: '#111', color: '#fff', borderRadius: 999, padding: '7px 16px', fontSize: 13, fontWeight: 600, boxShadow: '0 4px 14px rgba(0,0,0,.25)', opacity: refreshing ? 1 : Math.min(1, pull / 80) }}>
      {refreshing ? 'Refreshing…' : pull > 80 ? '↓ Release to refresh' : '↓ Pull to refresh'}
    </div>
  ) : null;
  if (!wide) return <div>{toolbar}{body}{toastEl}{helpEl}{pullEl}</div>;

  // Sent, nothing selected: the numbers, who still owes you a reply, and what was opened most recently (a folded group counts once).
  const overviewEl = (() => {
    if (p.box !== 'sent') return null;
    const item = (u: ThreadSummary[]): OverviewItem => {
      const g = sentGroup.get(u[0].id), lead = g?.lead ?? u[0];
      const who = g ? g.people.map(pe => (pe.name || pe.email).split(/[\s@]/)[0]).join(', ') : (otherOf(lead).name || otherOf(lead).email || '(unknown)');
      const at = Math.max(...u.map(x => x.date));
      const lastOpen = Math.max(0, ...u.map(x => { const l = tracking.get(x.id)?.last; return l ? new Date(l).getTime() : 0; })) || null;
      const openers = (g ? g.people.filter(pe => pe.threads.some(t => tracking.get(t.id)?.opened)).map(pe => (pe.name || pe.email).split(/[\s@]/)[0]) : (tracking.get(lead.id)?.opened ? [(otherOf(lead).name || otherOf(lead).email).split(/[\s@]/)[0]] : []));
      return { key: lead.id, who: `To: ${who}`, subject: g ? g.subject : lead.subject, at, days: ageDays(at), lastOpen, openedBy: openers.length ? (openers.length > 2 ? `${openers.length} people` : openers.join(', ')) : undefined, open: () => openThread(lead), follow: () => void (g ? followUpChain(g) : followUp(lead)), following: following === lead.id };
    };
    const items = sentUnits.map(item);
    const today = dayKey(Date.now());
    return <SentOverview sentToday={items.filter(it => dayKey(it.at) === today).length} tracked={sentCounts.tracked} opened={sentCounts.opened}
      waiting={sentUnits.filter(unitNoReply).map(item).sort((a, b) => b.at - a.at)}
      recent={items.filter(it => it.lastOpen).sort((a, b) => (b.lastOpen ?? 0) - (a.lastOpen ?? 0))} />;
  })();

  // Inbox, nothing selected: who is waiting on you and what is new from the people in your CRM (of what is loaded).
  const inboxOverviewEl = (() => {
    if (p.box !== 'inbox') return null;
    const all = threads ?? [];
    const item = (t: ThreadSummary): InboxItem => {
      const a = otherOf(t), m = a.email ? p.contactFor(a.email) : null;
      return { key: t.id, who: a.name || a.email || '(unknown)', tag: m ? (m.kind === 'deal' ? '💼 Deal' : `👤 ${m.role || 'Contact'}`) : undefined, subject: t.subject, at: t.date, days: ageDays(t.date), open: () => openThread(t) };
    };
    return <InboxOverview loaded={all.length} unread={all.filter(isUnread).length} sorted={triage.size > 0}
      waiting={all.filter(isWaitingOnYou).map(item)}
      contactsUnread={all.filter(t => isUnread(t) && isContactMail(t)).map(item)}
      needsReply={all.filter(t => triOf(t)?.c === 'reply').map(item)} />;
  })();

  // Two panes: each scrolls on its own, like Gmail.
  const paneH = 'calc(100vh - 215px)';
  return (
    <div>
      {toolbar}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(340px, 400px) minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
        <div style={{ height: paneH, minHeight: 480, overflowY: 'auto', paddingRight: 2 }}>{body}</div>
        <div style={{ height: paneH, minHeight: 480, overflowY: 'auto' }}>
          {open ? reader(true) : p.box === 'sent' ? overviewEl : p.box === 'inbox' && (threads?.length ?? 0) > 0 ? inboxOverviewEl : (
            <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--k-9ca3af)', background: 'var(--k-fff)', border: '1px dashed var(--k-e5e7eb)', borderRadius: 12, textAlign: 'center', padding: 24 }}>
              <div style={{ fontSize: 34 }} aria-hidden>✉️</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--k-374151)' }}>Select a conversation to read it</div>
              <div style={{ fontSize: 12.5 }}>j / k to move · r reply · a reply all · f forward · e archive · s star · # trash · / search</div>
            </div>
          )}
        </div>
      </div>
      {toastEl}{helpEl}
    </div>
  );
}

function ListSkeleton() {
  const bar = (w: string, h = 10): React.CSSProperties => ({ width: w, height: h, borderRadius: 5, background: 'var(--k-eef0f2)', animation: 'crmPulse 1.2s ease-in-out infinite' });
  return (
    <div aria-busy="true" aria-label="Loading your Gmail" style={{ background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, overflow: 'hidden' }}>
      <style>{'@keyframes crmPulse{0%,100%{opacity:.55}50%{opacity:1}}'}</style>
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} style={{ display: 'flex', gap: 12, padding: '13px 14px', borderTop: i ? '1px solid var(--k-f0f0f0)' : 'none' }}>
          <div style={{ ...bar('36px', 36), borderRadius: '50%', flexShrink: 0 }} />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={bar(`${40 + (i * 13) % 30}%`, 12)} />
            <div style={bar(`${70 - (i * 7) % 25}%`)} />
            <div style={bar(`${55 + (i * 11) % 30}%`, 8)} />
          </div>
        </div>
      ))}
    </div>
  );
}

function Empty({ title, sub, retry }: { title: string; sub: string; retry?: () => void }) {
  return (
    <div style={{ textAlign: 'center', padding: '48px 16px', color: 'var(--k-6b7280)', background: 'var(--k-fff)', border: '1px dashed var(--k-e5e7eb)', borderRadius: 12 }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--k-374151)' }}>{title}</div>
      <div style={{ fontSize: 13, marginTop: 6 }}>{sub}</div>
      {retry && <button type="button" onClick={retry} style={{ marginTop: 14, padding: '8px 18px', borderRadius: 20, border: 'none', background: '#c9922c', color: '#fff', fontWeight: 700, fontSize: 13.5, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>Try again</button>}
    </div>
  );
}

// Under the loading skeleton: after a few seconds, say so, so a slow server does not look like a broken page.
function SlowNote() {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 7000); return () => clearTimeout(t); }, []);
  if (!slow) return null;
  return <div role="status" style={{ textAlign: 'center', fontSize: 12.5, color: 'var(--k-9ca3af)', padding: '10px 12px' }}>Still loading. The server is slow right now; your mail is safe and this usually clears within a minute.</div>;
}

// A reply box under the conversation: type a short answer, Send (or ⌘/Ctrl+Enter). It waits 5 seconds so you can Undo.
function QuickReply({ last, me, isMobile, who, onSend, onFull }: { last: LiveMessage; me: string; isMobile: boolean; who: string; onSend: (all: boolean, text: string) => Promise<boolean>; onFull: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [all, setAll] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const others = addrCount(last.to) + addrCount(last.cc) > 1 || (!!me && parseAddr(last.from).email.toLowerCase() !== me && addrCount(last.to) + addrCount(last.cc) > 1);
  useEffect(() => { if (open) ref.current?.focus(); }, [open]);
  useEffect(() => {
    if (count === null) return;
    if (count > 0) { const t = setTimeout(() => setCount(c => (c === null ? null : c - 1)), 1000); return () => clearTimeout(t); }
    setCount(null); setBusy(true);
    void onSend(all, text.trim()).then(ok => { if (ok) { setText(''); setOpen(false); setAll(false); } }).finally(() => setBusy(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);
  // While this countdown runs it is listed for the Undo bar that follows you (PendingSendBar): it shows if this box scrolls out of reach.
  const undoRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<ReturnType<typeof addPendingSend> | null>(null);
  useEffect(() => {
    if (count === null || count <= 0) { pending.current?.remove(); pending.current = null; return; }
    if (pending.current) { pending.current.update(count); return; }
    pending.current = addPendingSend({ label: all ? 'everyone on the thread' : who, seconds: count, undo: () => setCount(null), reachable: () => elementReachable(undoRef.current) });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);
  useEffect(() => () => { pending.current?.remove(); pending.current = null; }, []);
  if (!open) return (
    <button type="button" onClick={() => setOpen(true)} style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', marginTop: 10, padding: '12px 16px', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, color: 'var(--k-9ca3af)', fontSize: 14, cursor: 'pointer', textAlign: 'left', fontFamily: "'DM Sans',sans-serif" }}>
      <Ic n="reply" size={16} /> Reply to {who}…
    </button>
  );
  const counting = count !== null;
  return (
    <div style={{ marginTop: 10, background: 'var(--k-fff)', border: '1px solid var(--k-c9922c, #c9922c)', borderRadius: 12, padding: 12 }}>
      <div style={{ fontSize: 12, color: 'var(--k-6b7280)', marginBottom: 6 }}>Replying to <b style={{ color: 'var(--k-111)' }}>{all ? 'everyone' : who}</b> · your signature is added</div>
      <textarea ref={ref} value={text} onChange={e => setText(e.target.value)} disabled={counting || busy} rows={isMobile ? 5 : 4} aria-label="Your reply" placeholder="Write a quick reply…"
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim() && !counting) { e.preventDefault(); setCount(5); } if (e.key === 'Escape' && !text.trim()) setOpen(false); }}
        style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: '9px 11px', borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-111)', fontSize: 14.5, lineHeight: 1.55, fontFamily: "'DM Sans',sans-serif" }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {counting ? (
          <>
            <span role="status" aria-live="polite" style={{ flex: 1, fontSize: 14, fontWeight: 600, color: 'var(--k-374151)' }}>Sending in {count}…</span>
            <button ref={undoRef} type="button" onClick={() => setCount(null)} style={{ height: 38, padding: '0 18px', background: 'var(--k-111)', color: '#fff', border: 'none', borderRadius: 9, fontWeight: 700, cursor: 'pointer' }}>Undo</button>
          </>
        ) : (
          <>
            <button type="button" disabled={!text.trim() || busy} onClick={() => setCount(5)} style={{ height: isMobile ? 44 : 38, padding: '0 22px', background: '#c9922c', color: '#fff', border: 'none', borderRadius: 9, fontSize: 14.5, fontWeight: 700, cursor: 'pointer', opacity: !text.trim() || busy ? 0.5 : 1 }}>{busy ? 'Sending…' : 'Send'}</button>
            {others && <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--k-374151)', cursor: 'pointer' }}><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} style={{ accentColor: '#c9922c' }} /> Reply all</label>}
            <span style={{ flex: 1 }} />
            <button type="button" onClick={() => onFull(text)} title="Move this to the full Compose window" style={{ border: 'none', background: 'none', color: 'var(--k-6b7280)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>Open in Compose ↗</button>
            <button type="button" onClick={() => { setOpen(false); setText(''); }} aria-label="Discard reply" style={{ border: 'none', background: 'none', color: 'var(--k-9ca3af)', fontSize: 16, cursor: 'pointer' }}>✕</button>
          </>
        )}
      </div>
    </div>
  );
}

// The relationship at a glance, under the contact bar of a conversation: their deals (with stage), what is still open
// for them, and the last thing logged on their card. Fetched once per contact; shows nothing if there is nothing to say.
type Glance = { deals: Array<{ id: string; property: string | null; stage: string | null; type: string | null }>; tasks: Array<{ id: string; title: string; due: string | null }>; last: { type: string; note: string; at: string } | null };
function GlanceStrip(p: { clientId: string; onOpenDeal: (id: string) => void }) {
  const [g, setG] = useState<Glance | null>(null);
  useEffect(() => {
    let live = true; setG(null);
    fetch(`/api/crm/contact-glance?clientId=${p.clientId}`).then(r => (r.ok ? r.json() : null)).then(j => { if (live && j) setG(j as Glance); }).catch(() => {});
    return () => { live = false; };
  }, [p.clientId]);
  if (!g || (!g.deals.length && !g.tasks.length && !g.last)) return null;
  const stageStyle = (st: string | null): React.CSSProperties => (st === 'Lost' ? { background: 'var(--k-f3f4f6)', color: 'var(--k-6b7280)' } : st === 'Closed' ? { background: 'var(--k-d1fae5)', color: 'var(--k-065f46)' } : { background: 'rgba(146,64,14,.12)', color: 'var(--k-92400e)' });
  const due = (d: string | null) => {
    if (!d) return '';
    const [y, mo, da] = d.slice(0, 10).split('-').map(Number), now = new Date();
    const days = Math.round((Date.UTC(y, mo - 1, da) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000);
    return days < 0 ? `${-days}d overdue` : days === 0 ? 'due today' : days === 1 ? 'due tomorrow' : `due ${new Date(y, mo - 1, da).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
  };
  return (
    <div style={{ flexBasis: '100%', display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5, color: 'var(--k-92400e)' }}>
      {g.deals.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontWeight: 700 }}>💼 {g.deals.length === 1 ? 'Deal' : `${g.deals.length} deals`}</span>
          {g.deals.slice(0, 4).map(d => (
            <button key={d.id} type="button" onClick={() => p.onOpenDeal(d.id)} title="Open this deal"
              style={{ ...stageStyle(d.stage), border: 'none', borderRadius: 10, padding: '2px 9px', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: "'DM Sans',sans-serif", maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {[d.stage, d.property].filter(Boolean).join(' · ') || 'Deal'}
            </button>
          ))}
          {g.deals.length > 4 && <span>+{g.deals.length - 4} more</span>}
        </div>
      )}
      {g.tasks.length > 0 && (
        <div style={{ overflowWrap: 'anywhere' }}>
          <span style={{ fontWeight: 700 }}>✓ Open</span>{' '}
          {g.tasks.slice(0, 3).map((t, i) => <React.Fragment key={t.id}>{i > 0 && ' · '}{t.title}{t.due ? <span style={{ opacity: 0.75 }}> ({due(t.due)})</span> : null}</React.Fragment>)}
        </div>
      )}
      {g.last && (
        <div style={{ overflowWrap: 'anywhere' }}><span style={{ fontWeight: 700 }}>Last logged</span> {ago(g.last.at)}: {g.last.type}{g.last.note ? <span style={{ opacity: 0.85 }}> — {g.last.note}</span> : null}</div>
      )}
    </div>
  );
}

function ThreadReader(p: {
  t: ThreadSummary; box: 'inbox' | 'sent'; canModify: boolean; onAct: (a: Act) => void; labels: GLabel[]; onLabel: (id: string, on: boolean) => void; onCreateLabel: (name: string) => Promise<GLabel | null>; account: string | null; self: string | null; isMobile: boolean; embedded: boolean; contactFor: (email: string) => ContactMatch;
  onOpenDeal: (id: string) => void; onOpenContact: (id: string) => void;
  onReply: Props['onReply']; onQuickReply: Props['onQuickReply']; onCreateDeal: Props['onCreateDeal']; teammates: Props['teammates']; onForward: Props['onForward']; onBack: () => void;
  notify: Props['notify']; onAddContact: Props['onAddContact'];
  chain?: ThreadSummary[]; // Sent: every thread of this email chain (all people, all sends), read together as one conversation
}) {
  const chainKey = p.chain && p.chain.length > 1 ? p.chain.map(t => t.id).join(',') : '';
  const [msgs, setMsgs] = useState<LiveMessage[] | null>(null);
  const [dismissedWarn, setDismissedWarn] = useState(false);
  const [err, setErr] = useState('');
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [newestFirst, setNewestFirst] = useState(false);
  const [cur, setCur] = useState<number | null>(null); // the message n / p / the jump strip last landed on (index in reading order)
  useEffect(() => { try { setNewestFirst(localStorage.getItem(ORDER_KEY) === 'newest'); } catch { /* default */ } }, []);
  const ordered = useMemo(() => { const base = sortMsgs(msgs ?? []); return newestFirst ? base.reverse() : base; }, [msgs, newestFirst]);
  const chrono = useMemo(() => sortMsgs(msgs ?? []), [msgs]);
  const goTo = (id: string) => {
    setFolded(prev => { const n = new Set(prev); n.delete(id); return n; });
    setCur(ordered.findIndex(m => m.id === id));
    setTimeout(() => document.getElementById(`gm-msg-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  };
  const step = (dir: 1 | -1) => {
    if (!ordered.length) return;
    const base = cur ?? (newestFirst ? 0 : ordered.length - 1);
    const next = Math.max(0, Math.min(ordered.length - 1, base + dir));
    goTo(ordered[next].id);
  };
  const allOpen = ordered.length > 0 && ordered.every(m => !folded.has(m.id));
  const toggleAll = () => setFolded(allOpen ? new Set(ordered.map(m => m.id)) : new Set());
  const flip = () => setNewestFirst(v => { const n = !v; try { localStorage.setItem(ORDER_KEY, n ? 'newest' : 'oldest'); } catch { /* ignore */ } return n; });
  const [details, setDetails] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [viewing, setViewing] = useState<{ files: { url: string; name: string; type?: string | null }[]; start: number } | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [filed, setFiled] = useState<Set<string>>(() => new Set());
  const [savedAtt, setSavedAtt] = useState<Set<string>>(() => new Set());
  const [remindOpen, setRemindOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false); // phones: the contact's phone, tags and recent activity sit behind "Details"
  const [shareOpen, setShareOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState<'summarize' | 'reply' | null>(null);
  const [aiNote, setAiNote] = useState('');
  const [summary, setSummary] = useState<string | null>(null);
  const [opens, setOpens] = useState<Map<string, { opened: boolean; n: number; last: string | null }>>(() => new Map());
  useEffect(() => {
    let live = true;
    supabase.from('crm_deal_emails').select('gmail_message_id,opened_at,last_opened_at,open_count').in('gmail_thread_id', chainKey ? chainKey.split(',') : [p.t.id]).eq('direction', 'sent').eq('tracked', true)
      .then(({ data }) => {
        if (!live) return;
        const m = new Map<string, { opened: boolean; n: number; last: string | null }>();
        for (const r of (data ?? []) as Array<{ gmail_message_id: string | null; opened_at: string | null; last_opened_at: string | null; open_count: number | null }>)
          if (r.gmail_message_id) m.set(r.gmail_message_id, { opened: !!r.opened_at, n: r.open_count ?? (r.opened_at ? 1 : 0), last: r.last_opened_at ?? r.opened_at });
        setOpens(m);
      });
    return () => { live = false; };
  }, [p.t.id, chainKey]);

  // The copies behind each message of a chain (one per person per send) and, from the tracking above, who opened which.
  const [copies, setCopies] = useState<Map<string, LiveMessage[]>>(() => new Map());
  const opensV = useMemo(() => {
    const m = new Map(opens);
    for (const [id, list] of copies) {
      if (list.length < 2) continue;
      const rows = list.map(c => opens.get(c.id)).filter((x): x is { opened: boolean; n: number; last: string | null } => !!x);
      if (!rows.length) continue;
      const last = rows.map(r => r.last).filter((x): x is string => !!x).sort().pop() ?? null;
      m.set(id, { opened: rows.some(r => r.opened), n: rows.reduce((a, r) => a + r.n, 0), last });
    }
    return m;
  }, [opens, copies]);
  // "Nathan 3× opened · not yet: Joe, Derek" for a message that went to several people.
  const copyWho = (c: LiveMessage) => { const a = parseAddr(c.to); return (a.name || a.email).split(/[\s@]/)[0]; };
  const openedBy = (m: LiveMessage) => {
    const list = copies.get(m.id);
    if (!list || list.length < 2) return '';
    const who = copyWho;
    const yes = list.filter(c => opens.get(c.id)?.opened), no = list.filter(c => !opens.get(c.id)?.opened);
    return [yes.length ? `${yes.map(c => `${who(c)}${(opens.get(c.id)?.n ?? 0) > 1 ? ` ${opens.get(c.id)!.n}×` : ''}`).join(', ')} opened` : '', no.length ? `${yes.length ? 'not yet: ' : 'Not opened by '}${no.map(who).join(', ')}` : ''].filter(Boolean).join(' · ');
  };

  const openChip = (m: LiveMessage) => {
    const cps = copies.get(m.id), o = opensV.get(m.id)!;
    if (cps && cps.length > 1) {
      const seen = cps.filter(c => opens.get(c.id)?.opened);
      return seen.length === cps.length ? `👁 All ${cps.length} opened` : seen.length <= 2 ? `👁 ${seen.map(copyWho).join(', ')} opened` : `👁 ${seen.length} of ${cps.length} opened`;
    }
    return `👁 Opened${o.n > 1 ? ` ${o.n}×` : ''}${o.last ? ` · ${when(new Date(o.last).getTime())}` : ''}`;
  };

  useEffect(() => {
    let live = true;
    setErr('');
    if (chainKey) { // a chain: read every thread together, like one Gmail conversation
      setMsgs(null); setDismissedWarn(false);
      Promise.all((p.chain ?? []).map(t => loadThread(p.account, t.id, t.date))).then(lists => {
        if (!live) return;
        const ok = lists.filter((l): l is LiveMessage[] => !!l);
        if (!ok.length) { setErr('Could not open this conversation.'); setMsgs([]); return; }
        const merged = mergeChain(ok, (p.self ?? p.account ?? '').toLowerCase());
        setCopies(merged.copies);
        const list = sortMsgs(merged.msgs); setMsgs(list); setFolded(initialFolds(list)); setCur(null);
      });
      return () => { live = false; };
    }
    setCopies(new Map());
    const cached = threadCache.get(threadKey(p.account, p.t.id, p.t.date));
    const show = (raw: LiveMessage[]) => { const list = sortMsgs(raw); setMsgs(list); setFolded(initialFolds(list)); setCur(null); }; // older, already-read messages fold like Gmail
    if (cached) { show(cached); return () => { live = false; }; }
    setMsgs(null); setDismissedWarn(false);
    loadThread(p.account, p.t.id, p.t.date).then(list => {
      if (!live) return;
      if (!list) { setErr('Could not open this conversation.'); setMsgs([]); } else show(list);
    });
    return () => { live = false; };
  }, [p.t.id, p.t.date, p.account, chainKey]);

  // PDFs and pictures open in a new tab; everything else downloads. ⬇ always downloads.
  const fetchFile = async (m: LiveMessage, a: { part: string; mime: string }) => {
    const r = await fetch(`/api/gmail/mailbox-attachment?messageId=${m.id}&part=${encodeURIComponent(a.part)}${p.account ? `&account=${encodeURIComponent(p.account)}` : ''}`);
    if (!r.ok) throw new Error(String(r.status));
    return URL.createObjectURL(new Blob([await r.blob()], { type: a.mime }));
  };
  const openAtt = async (m: LiveMessage, a: { part: string; name: string; mime: string }, asDownload = false) => {
    // A PDF or picture opens straight from the server in the browser's own viewer: no popup-then-blob dance, which phones
    // (and the home-screen app) block. Downloads still go through a blob so the file keeps its name.
    if (!asDownload && (viewable(a) || previewable(a.mime))) {
      // Everything the viewer can show opens in it, and ←/→ steps through the message's other viewable files.
      const acct = p.account ? `&account=${encodeURIComponent(p.account)}` : '';
      const shown = m.attachments.filter(x => viewable(x) || previewable(x.mime));
      const files = shown.map(x => ({ url: `/api/gmail/mailbox-attachment?messageId=${m.id}&part=${encodeURIComponent(x.part)}${previewable(x.mime) ? '&inline=1' : ''}${acct}`, name: x.name, type: x.mime }));
      setViewing({ files, start: Math.max(0, shown.findIndex(x => x.part === a.part)) });
      return;
    }
    setBusy(`${m.id}:${a.part}`); setErr('');
    try {
      const url = await fetchFile(m, a);
      const link = document.createElement('a'); link.href = url; link.download = a.name; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    } catch { setErr(`Couldn’t open ${a.name} — try again.`); }
    finally { setBusy(null); }
  };

  // A meeting invite in the mail → your Google Calendar (the same event Outlook or Google would have added), after a confirm.
  const addInvite = async (m: LiveMessage, a: { part: string; name: string; mime: string }) => {
    setBusy(`${m.id}:${a.part}`); setErr('');
    try {
      // Read the text straight off the response — the page's security policy does not allow fetching a blob: address.
      const r0 = await fetch(`/api/gmail/mailbox-attachment?messageId=${m.id}&part=${encodeURIComponent(a.part)}${p.account ? `&account=${encodeURIComponent(p.account)}` : ''}`);
      if (!r0.ok) throw new Error(String(r0.status));
      const ev = parseIcs(await r0.text());
      if (!ev) { p.notify('Could not read a meeting out of that invite.'); return; }
      if (ev.method === 'CANCEL') { p.notify(`“${ev.title}” was cancelled by the organizer — nothing to add.`); return; }
      const ok = await confirmDialog(`Add “${ev.title}” — ${describeWhen(ev)}${ev.location ? ` · ${ev.location}` : ''} — to your Google Calendar?${ev.recurrence ? ' It repeats, so the whole series is added.' : ''}`, { confirmLabel: 'Add to calendar' });
      if (!ok) return;
      const r = await fetch('/api/calendar/import-invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ev) });
      const j = await r.json().catch(() => ({}));
      p.notify(r.ok ? `Added to your calendar: ${ev.title}` : (j.message ?? j.error ?? 'Could not add it to your calendar.'));
    } catch { p.notify('Could not reach your calendar — try again.'); }
    finally { setBusy(null); }
  };

  // File to CRM: copy this one message onto the deal/contact card (attachments included) — the whole team sees it there.
  const fileTo = async (m: LiveMessage, target: NonNullable<ContactMatch>) => {
    setWorking(m.id);
    try {
      const r = await fetch('/api/gmail/file-message', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: m.id, account: p.account ?? undefined, ...(target.kind === 'deal' ? { dealId: target.id } : { clientId: target.id }) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { p.notify(j.error ?? 'Could not file this message.'); return; }
      setFiled(prev => new Set(prev).add(m.id));
      p.notify(j.already ? `Already on ${target.label}` : `Filed to ${target.label}`);
    } finally { setWorking(null); }
  };
  // File the whole conversation at once (every message; the route skips ones already on the card).
  const [filingAll, setFilingAll] = useState(false);
  const fileAll = async (target: NonNullable<ContactMatch>): Promise<boolean> => {
    if (!msgs?.length) return false;
    setFilingAll(true);
    let added = 0, already = 0, failed = 0;
    try {
      for (const m of msgs) {
        const r = await fetch('/api/gmail/file-message', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId: m.id, account: p.account ?? undefined, ...(target.kind === 'deal' ? { dealId: target.id } : { clientId: target.id }) }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { failed++; continue; }
        if (j.already) already++; else added++;
        setFiled(prev => new Set(prev).add(m.id));
      }
    } finally { setFilingAll(false); }
    p.notify(failed ? `Filed ${added + already} of ${msgs.length} to ${target.label} — ${failed} failed, try again`
      : added ? `Filed ${added} message${added === 1 ? '' : 's'} to ${target.label}${already ? ` (${already} already there)` : ''}`
      : `All ${msgs.length} already on ${target.label}`);
    return failed === 0;
  };
  // Save to Docs: put this attachment on the deal's Docs tab (the only place outgoing email can attach files from).
  const saveToDeal = async (m: LiveMessage, a: { part: string; name: string }, deal: NonNullable<ContactMatch>) => {
    const key = `${m.id}:${a.part}`;
    setBusy(key);
    try {
      const r = await fetch('/api/gmail/save-attachment', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'gmail', messageId: m.id, part: a.part, dealId: deal.id, account: p.account ?? undefined }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { p.notify(j.error ?? 'Could not save the file.'); return; }
      setSavedAtt(prev => new Set(prev).add(key));
      p.notify(j.duplicate ? `Already in ${deal.label}’s Docs` : `Saved to ${deal.label}’s Docs`);
    } finally { setBusy(null); }
  };
  const addContact = async (m: LiveMessage, email: string, name: string) => {
    setWorking(m.id);
    try { await p.onAddContact(email, name); } finally { setWorking(null); }
  };

  // Gmail's shortcuts: r reply · a reply all · f forward · Esc back (ignored while typing or when a modifier is held).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const last = msgs && msgs.length ? msgs[msgs.length - 1] : null;
      if (e.key === 'Escape' || e.key === 'u') { p.onBack(); return; }
      if (e.key === 'o') { e.preventDefault(); toggleAll(); return; }
      if (e.key === 'n' || e.key === 'p') { e.preventDefault(); step(e.key === 'n' ? 1 : -1); return; }
      if (!last) return;
      if (e.key === 'r') { e.preventDefault(); p.onReply(last, p.t.id, false, p.account); }
      else if (e.key === 'a') { e.preventDefault(); p.onReply(last, p.t.id, true, p.account); }
      else if (e.key === 'f') { e.preventDefault(); p.onForward(last, p.t.id, p.account); }
      else if (p.canModify && e.key === 'e' && p.box === 'inbox') { e.preventDefault(); p.onAct('archive'); }
      else if (p.canModify && (e.key === '#' || e.key === 'Delete')) { e.preventDefault(); p.onAct('trash'); }
      else if (p.canModify && e.key === 's') { e.preventDefault(); p.onAct(p.t.starred ? 'unstar' : 'star'); }
      else if (p.canModify && e.key === 'U') { e.preventDefault(); p.onAct('unread'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [msgs, p]);

  const btn: React.CSSProperties = {
    minHeight: p.isMobile ? 40 : 32, padding: '0 14px', borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)',
    fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap',
  };
  const last = msgs && msgs.length ? msgs[msgs.length - 1] : null;
  const me = (p.self ?? p.account ?? '').toLowerCase();
  const toSummary = (m: LiveMessage) => {
    const list = (m.to || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(s => parseAddr(s)).filter(a => a.email);
    const names = list.map(a => (a.email.toLowerCase() === me ? 'me' : (a.name || a.email)));
    const cc = addrCount(m.cc);
    const shown = names.length <= 3 ? names : names.slice(0, 2);
    return `to ${shown.join(', ') || '—'}${names.length > shown.length ? ` +${names.length - shown.length}` : ''}${cc ? ` · cc ${cc}` : ''}`;
  };

  // ✨ AI help: summarize the conversation, or draft a reply that opens in Compose for you to read and change. Nothing is ever sent.
  const ai = async (action: 'summarize' | 'reply', instruction?: string) => {
    if (!msgs?.length || aiBusy) return;
    setAiBusy(action); setAiOpen(false); setErr('');
    try {
      const r = await fetch('/api/crm/email-assist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        action, instruction,
        messages: msgs.map(m => ({ from: m.from, date: whenLong(m.date), text: m.text })),
        contact: threadTarget ? { label: threadTarget.label, role: threadTarget.role, sub: threadTarget.sub } : undefined,
      }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.text) { p.notify(j.error ?? 'The assistant could not do that — try again.'); return; }
      if (action === 'summarize') { setSummary(String(j.text)); return; }
      const html = String(j.text).split(/\n{2,}/).map(par => `<p>${par.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`).join('');
      const l = msgs[msgs.length - 1];
      p.onReply(l, p.t.id, false, p.account, html);
      p.notify('Draft ready — read it over, fill in any [brackets], then send.');
    } catch { p.notify('Could not reach the assistant — try again.'); } finally { setAiBusy(null); }
  };

  // 👥 Share: file the whole conversation on the contact/deal card (so they can read it) and tap a teammate on the shoulder.
  const share = async (mate: { id: string; name: string }) => {
    if (!threadTarget || sharing) return;
    setShareOpen(false); setSharing(true);
    try {
      if (msgs?.length && !msgs.every(m => filed.has(m.id))) { const ok = await fileAll(threadTarget); if (!ok) { p.notify('Could not file every message, so nothing was shared — try again.'); return; } }
      const r = await fetch('/api/crm/email-share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientId: mate.id, subject: p.t.subject, ...(threadTarget.kind === 'deal' ? { dealId: threadTarget.id } : { contactId: threadTarget.id }) }) });
      const j = await r.json().catch(() => ({}));
      p.notify(r.ok ? `Shared with ${mate.name.split(' ')[0]} — they’ll see it on ${threadTarget.label}’s card` : (j.error ?? 'Could not share — try again.'));
    } catch { p.notify('Could not share — try again.'); } finally { setSharing(false); }
  };

  // ⏰ Remind me: a real CRM follow-up task (shows on Tasks and your dashboard), linked to the contact/deal when we know them.
  const remind = async (due: string) => {
    setRemindOpen(false);
    try {
      const uid = (await supabase.auth.getSession()).data.session?.user?.id;
      const l = msgs && msgs.length ? msgs[msgs.length - 1] : null;
      const other = l ? (me && parseAddr(l.from).email.toLowerCase() === me ? parseAddr(l.to) : parseAddr(l.from)) : { name: '', email: '' };
      const who = threadTarget?.label ?? (other.name || other.email || 'this email');
      const r = await fetch('/api/crm/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        title: `Follow up: ${p.t.subject}`.slice(0, 140),
        description: `Email conversation with ${who}${l ? ` — last message ${whenLong(l.date)}` : ''}. Find it in Emails by searching “${p.t.subject.slice(0, 60)}”.`,
        due_date: due, type: 'follow_up', priority: 'normal', assigned_to: uid || undefined,
        ...(threadTarget ? (threadTarget.kind === 'deal' ? { deal_id: threadTarget.id } : { client_id: threadTarget.id }) : {}),
      }) });
      if (!r.ok) { p.notify('Could not set the reminder — try again.'); return; }
      // Like every other task in the CRM, it also goes on your Google Calendar (best effort — the task is saved either way).
      let cal = '';
      try {
        const cr = await fetch('/api/calendar/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: uid, title: `Follow up: ${p.t.subject}`.slice(0, 140), due_date: due, notes: `Email conversation with ${who}`, client_name: threadTarget?.label ?? '', task_type: 'follow_up' }) });
        const cj = await cr.json().catch(() => ({}));
        cal = cj.success ? ' and your calendar' : cj.error === 'scope_missing' ? ' (reconnect Google in Settings to add it to your calendar too)' : '';
      } catch { /* calendar is optional */ }
      p.notify(`Reminder set for ${ymdLabel(due)} — it’s on your Tasks${cal.startsWith(' and') ? cal : ''}${cal.startsWith(' (') ? cal : ''}`);
    } catch { p.notify('Could not set the reminder — try again.'); }
  };

  // Who this conversation is with: the first outside party we know (a deal wins over a contact card).
  const threadTarget: NonNullable<ContactMatch> | null = (() => {
    let found: NonNullable<ContactMatch> | null = null;
    for (const m of msgs ?? []) {
      const f = parseAddr(m.from);
      const o = me && f.email.toLowerCase() === me ? parseAddr(m.to) : f;
      const hit = o.email ? p.contactFor(o.email) : null;
      if (hit && (!found || (hit.kind === 'deal' && found.kind !== 'deal'))) found = hit;
    }
    return found;
  })();

  // The reply box sits next to the NEWEST message: under the list when reading oldest-first, above it when newest-first.
  const quickEl = last ? (
        <QuickReply key={last.id} last={last} me={me} isMobile={p.isMobile} who={(me && parseAddr(last.from).email.toLowerCase() === me ? parseAddr(last.to) : parseAddr(last.from)).name || parseAddr(last.from).email || 'them'}
          onSend={async (all, text) => {
            const ok = await p.onQuickReply(last, p.t.id, all, text);
            if (ok) { threadCache.clear(); setTimeout(() => { void loadThread(p.account, p.t.id, p.t.date).then(l => { if (l) { const sorted = sortMsgs(l); setMsgs(sorted); setFolded(initialFolds(sorted)); } }); }, 1800); }
            return ok;
          }}
          onFull={text => p.onReply(last, p.t.id, false, p.account, text.trim() ? text.trim().split(/\n{2,}/).map(par => `<p>${par.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`).join('') : undefined)} />
  ) : null;

  // Archive / unread / star / label / trash. On a phone they sit beside ← Back (like Gmail's top bar) so the message starts sooner.
  const changeGroup = p.canModify ? (
    <div role="group" aria-label="Change this conversation" style={{ display: 'inline-flex', gap: 4, ...(p.isMobile ? { marginLeft: 'auto' } : {}) }}>
                {p.box === 'inbox' && <button type="button" style={{ ...btn, padding: '0 10px' }} onClick={() => p.onAct('archive')} title="Archive (e)" aria-label="Archive"><Ic n="archive" /></button>}
                <button type="button" style={{ ...btn, padding: '0 10px' }} onClick={() => p.onAct('unread')} title="Mark unread (Shift+U)" aria-label="Mark unread"><Ic n="mail" /></button>
                <button type="button" style={{ ...btn, padding: '0 10px', color: p.t.starred ? '#c9922c' : undefined }} onClick={() => p.onAct(p.t.starred ? 'unstar' : 'star')} title={p.t.starred ? 'Remove star (s)' : 'Star (s)'} aria-label={p.t.starred ? 'Remove star' : 'Star'}><Ic n="star" fill={p.t.starred} /></button>
                <LabelMenu labels={p.labels} current={new Set(p.t.labels ?? [])} onToggle={p.onLabel} onCreate={p.onCreateLabel} buttonStyle={{ ...btn, padding: '0 10px', display: 'inline-flex', alignItems: 'center' }} />
                <button type="button" style={{ ...btn, padding: '0 10px' }} onClick={() => p.onAct('trash')} title="Move to Trash (#)" aria-label="Move to Trash"><Ic n="trash" /></button>
              </div>
  ) : null;

  return (
    <div style={p.isMobile ? { paddingBottom: 76 } : undefined}>
      {p.isMobile && last && (
        // Phone: Reply / Reply all / Forward live in a bar just above the tab bar, like Gmail's, so they are always one tap away.
        <div role="group" aria-label="Reply" style={{ position: 'fixed', left: 0, right: 0, bottom: 'calc(62px + env(safe-area-inset-bottom))', zIndex: 30, display: 'flex', gap: 8, padding: '8px 12px', background: 'color-mix(in srgb, var(--c-canvas) 55%, transparent)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)', borderTop: '1px solid var(--c-line)' }}>
          <button type="button" onClick={() => p.onReply(last, p.t.id, false, p.account)} style={{ flex: '1 1 0', minHeight: 48, borderRadius: 24, border: 'none', background: '#c9922c', color: '#fff', fontWeight: 700, fontSize: 15, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>↩ Reply</button>
          <button type="button" onClick={() => p.onReply(last, p.t.id, true, p.account)} style={{ flex: '1 1 0', minHeight: 48, borderRadius: 24, border: '1px solid var(--c-line)', background: 'var(--c-surface)', color: 'var(--c-ink)', fontWeight: 600, fontSize: 14.5, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>↩↩ Reply all</button>
          <button type="button" onClick={() => p.onForward(last, p.t.id, p.account)} style={{ flex: '1 1 0', minHeight: 48, borderRadius: 24, border: '1px solid var(--c-line)', background: 'var(--c-surface)', color: 'var(--c-ink)', fontWeight: 600, fontSize: 14.5, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>↪ Forward</button>
        </div>
      )}
      {viewing && <DocPreviewModal file={viewing.files[viewing.start]} files={viewing.files} start={viewing.start} onClose={() => setViewing(null)} />}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        {p.isMobile ? (
          // Phone: a slim top bar like Gmail's (round back arrow on the left, the change icons on the right) that stays put while you read.
          <div style={{ position: 'sticky', top: 0, zIndex: 6, flexBasis: 'calc(100% + 52px)', display: 'flex', alignItems: 'center', gap: 8, margin: '-12px -26px 4px', padding: '8px 14px 8px 14px', background: 'color-mix(in srgb, var(--c-canvas) 55%, transparent)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)', borderBottom: '1px solid var(--c-line)' }}>
            {!p.embedded && <button type="button" onClick={p.onBack} aria-label="Back to the list" style={{ ...btn, width: 44, height: 44, padding: 0, borderRadius: 22, fontSize: 22, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>←</button>}
            {changeGroup}
          </div>
        ) : (
          !p.embedded && <button type="button" onClick={p.onBack} title="Back to the list (Esc)" style={btn}>← Back</button>
        )}
        <h2 style={{ margin: 0, flex: p.isMobile ? '1 1 100%' : '1 1 240px', minWidth: 0, fontSize: p.isMobile ? 22 : 21, fontWeight: 700, color: 'var(--k-111)', lineHeight: 1.3, overflowWrap: 'anywhere' }}>
          {p.t.subject}
          {msgs && msgs.length > 1 && <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 600, color: 'var(--k-9ca3af)', whiteSpace: 'nowrap' }}>{msgs.length} messages</span>}
        </h2>
        {last && (
          <div className="crm-tabs-scroll" style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: p.isMobile ? 'nowrap' : 'wrap', maxWidth: '100%', ...(p.isMobile ? { flexBasis: '100%', overflowX: 'auto' } : {}) }}>
            <a href={`https://mail.google.com/mail/${p.account ? `?authuser=${encodeURIComponent(p.account)}` : ''}#all/${p.t.id}`} target="_blank" rel="noopener noreferrer" title="Open this conversation in Gmail (labels, trash…)"
              style={{ ...btn, display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}>Gmail ↗</a>
            {!p.isMobile && (<>
            <button type="button" style={{ ...btn, background: '#c9922c', borderColor: '#c9922c', color: '#fff', fontWeight: 700 }} onClick={() => p.onReply(last, p.t.id, false, p.account)} title="Reply (r)">↩ Reply</button>
            <button type="button" style={btn} onClick={() => p.onReply(last, p.t.id, true, p.account)} title="Reply all (a)">↩↩ All</button>
            <button type="button" style={btn} onClick={() => p.onForward(last, p.t.id, p.account)} title="Forward (f)">↪ Forward</button>
            </>)}
            <div style={{ position: 'relative' }}>
              <button type="button" style={{ ...btn, opacity: aiBusy ? 0.6 : 1 }} disabled={!!aiBusy || !msgs?.length} onClick={() => setAiOpen(v => !v)} aria-haspopup="menu" aria-expanded={aiOpen} title="AI help with this conversation">{aiBusy ? (aiBusy === 'summarize' ? '✨ Reading…' : '✨ Writing…') : '✨ AI'}</button>
              {aiOpen && (
                <>
                  <div onClick={() => setAiOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 29 }} />
                  <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 30, width: 290, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.14)', overflow: 'hidden' }}>
                    <button role="menuitem" type="button" onClick={() => void ai('summarize')} style={{ display: 'block', width: '100%', padding: '10px 12px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: "'DM Sans',sans-serif" }}>
                      <span style={{ display: 'block', fontSize: 13.5, fontWeight: 700, color: 'var(--k-111)' }}>Summarize this conversation</span>
                      <span style={{ display: 'block', fontSize: 12, color: 'var(--k-9ca3af)' }}>What they want, key facts, next step</span>
                    </button>
                    <div style={{ padding: '8px 12px 4px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)', borderTop: '1px solid var(--k-f0f0f0)' }}>Draft a reply that…</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '8px 12px 4px', background: 'var(--k-fafafa)' }}>
                      {([['Says yes, suggests a call', 'Say yes and suggest a quick call this week'], ['Asks for details', 'Ask for the details I still need to move forward'], ['Politely passes', 'Politely decline and keep the door open'], ['Sends next steps', 'Thank them and lay out the next steps']] as Array<[string, string]>).map(([label, ins]) => (
                        <button key={label} type="button" onClick={() => void ai('reply', ins)} style={{ padding: '0 10px', height: 28, border: '1px solid var(--k-d1d5db)', borderRadius: 14, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 12.5, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{label}</button>
                      ))}
                    </div>
                    <form onSubmit={e => { e.preventDefault(); void ai('reply', aiNote.trim() || undefined); setAiNote(''); }} style={{ display: 'flex', gap: 6, padding: 8, background: 'var(--k-fafafa)' }}>
                      <input value={aiNote} onChange={e => setAiNote(e.target.value)} placeholder="…or tell me what to say" aria-label="What the reply should say" maxLength={300}
                        style={{ flex: 1, minWidth: 0, height: 30, padding: '0 8px', borderRadius: 6, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-111)', fontSize: 13 }} />
                      <button type="submit" style={{ padding: '0 10px', borderRadius: 6, border: 'none', background: '#c9922c', color: '#fff', fontWeight: 700, fontSize: 12.5, cursor: 'pointer' }}>Draft</button>
                    </form>
                  </div>
                </>
              )}
            </div>
            <div style={{ position: 'relative' }}>
              <button type="button" style={btn} onClick={() => setRemindOpen(v => !v)} aria-haspopup="menu" aria-expanded={remindOpen} title="Create a follow-up task for this conversation">⏰ Remind me</button>
              {remindOpen && (
                <>
                  <div onClick={() => setRemindOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 29 }} />
                  <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 30, minWidth: 220, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.14)', overflow: 'hidden' }}>
                    <div style={{ padding: '7px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)' }}>Follow up on…</div>
                    {([['Tomorrow', ymdPlus(1)], ['In 3 days', ymdPlus(3)], ['Next Monday', ymdNextMonday()], ['In 2 weeks', ymdPlus(14)]] as Array<[string, string]>).map(([label, ymd]) => (
                      <button key={label} role="menuitem" type="button" onClick={() => void remind(ymd)}
                        style={{ display: 'flex', width: '100%', justifyContent: 'space-between', gap: 12, padding: '9px 12px', border: 'none', borderTop: '1px solid var(--k-f0f0f0)', background: 'none', cursor: 'pointer', fontSize: 13.5, color: 'var(--k-111)', fontFamily: "'DM Sans',sans-serif", textAlign: 'left' }}>
                        <span style={{ fontWeight: 600 }}>{label}</span><span style={{ color: 'var(--k-9ca3af)' }}>{ymdLabel(ymd)}</span>
                      </button>
                    ))}
                    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '9px 12px', borderTop: '1px solid var(--k-f0f0f0)', fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)' }}>
                      Pick a date
                      <input type="date" min={ymdPlus(1)} onChange={e => { if (e.target.value) void remind(e.target.value); }} style={{ fontSize: 13, border: '1px solid var(--k-e5e7eb)', borderRadius: 6, padding: '3px 6px', background: 'var(--k-fff)', color: 'var(--k-111)' }} />
                    </label>
                  </div>
                </>
              )}
            </div>
            {!p.isMobile && changeGroup}
          </div>
        )}
      </div>
      {threadTarget && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, padding: '9px 12px', background: 'var(--k-fffbeb)', border: '1px solid var(--k-fde68a)', borderRadius: 10 }}>
          <button type="button" onClick={() => (threadTarget.kind === 'deal' ? p.onOpenDeal(threadTarget.id) : p.onOpenContact(threadTarget.id))}
            style={{ flex: '1 1 200px', minWidth: 0, textAlign: 'left', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 13, color: 'var(--k-92400e)', fontWeight: 700, fontFamily: "'DM Sans',sans-serif", overflowWrap: 'anywhere' }}>
            {threadTarget.kind === 'deal' ? '💼' : '👤'} {threadTarget.label}{threadTarget.sub ? <span style={{ fontWeight: 500 }}> · {threadTarget.sub}</span> : null} →
          </button>
          {p.isMobile && (
            <button type="button" onClick={() => setDetailsOpen(v => !v)} aria-expanded={detailsOpen} style={{ ...btn, flexShrink: 0 }}>{detailsOpen ? 'Hide ▴' : 'Details ▾'}</button>
          )}
          {(!p.isMobile || detailsOpen) && (threadTarget.phone || threadTarget.company || threadTarget.role || threadTarget.touched || (threadTarget.tags && threadTarget.tags.length > 0)) && (
            <div style={{ flexBasis: '100%', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12.5, color: 'var(--k-92400e)' }}>
              {threadTarget.phone && <a href={`tel:${threadTarget.phone.replace(/[^\d+]/g, '')}`} style={{ color: 'inherit', fontWeight: 700, textDecoration: 'none' }}>📞 {threadTarget.phone}</a>}
              {threadTarget.company && <span>🏢 {threadTarget.company}</span>}
              {threadTarget.role && <span>{threadTarget.role}</span>}
              {threadTarget.touched && <span>Last contact {ago(threadTarget.touched)}</span>}
              {(threadTarget.tags ?? []).map(tg => <span key={tg} style={{ background: 'rgba(146,64,14,.1)', borderRadius: 10, padding: '0 8px', fontWeight: 600 }}>{tg}</span>)}
            </div>
          )}
          {threadTarget.kind === 'contact' && (!p.isMobile || detailsOpen) && <GlanceStrip clientId={threadTarget.id} onOpenDeal={p.onOpenDeal} />}
          {p.teammates.length > 0 && (
            <div style={{ position: 'relative' }}>
              <button type="button" style={btn} disabled={sharing} onClick={() => setShareOpen(v => !v)} aria-haspopup="menu" aria-expanded={shareOpen} title="File this conversation on the card and notify a teammate">{sharing ? 'Sharing…' : '👥 Share'}</button>
              {shareOpen && (
                <>
                  <div onClick={() => setShareOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 29 }} />
                  <div role="menu" style={{ position: 'absolute', left: 0, top: 'calc(100% + 4px)', zIndex: 30, minWidth: 210, maxHeight: 260, overflowY: 'auto', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}>
                    <div style={{ padding: '7px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)' }}>Share with…</div>
                    {p.teammates.map(m => <button key={m.id} role="menuitem" type="button" onClick={() => void share(m)} style={{ display: 'block', width: '100%', padding: '9px 12px', border: 'none', borderTop: '1px solid var(--k-f0f0f0)', background: 'none', cursor: 'pointer', textAlign: 'left', fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', fontFamily: "'DM Sans',sans-serif" }}>{m.name}</button>)}
                  </div>
                </>
              )}
            </div>
          )}
          {threadTarget.kind === 'contact' && (
            <button type="button" style={btn} onClick={() => p.onCreateDeal(threadTarget.id, p.t.subject)} title="Start a deal for this person — the contact is filled in">＋ Deal</button>
          )}
          {msgs && msgs.length > 1 && (
            <button type="button" disabled={filingAll || (msgs.length > 0 && msgs.every(m => filed.has(m.id)))} onClick={() => void fileAll(threadTarget)} style={btn}
              title="Copy every message in this conversation onto the card so the team sees the whole thread">
              {filingAll ? 'Filing…' : msgs.every(m => filed.has(m.id)) ? '✓ All filed' : `📁 File all ${msgs.length}`}
            </button>
          )}
        </div>
      )}
      {msgs && !dismissedWarn && (() => {
        const lastO = [...msgs].reverse().find(m => parseAddr(m.from).email.toLowerCase() !== me);
        if (!lastO) return null;
        const r = assessEmail({ from: lastO.from, subject: lastO.subject, text: lastO.text, html: lastO.html, replyTo: lastO.replyTo, authFail: lastO.authFail,
          attachments: lastO.attachments, teamNames: p.teammates.map(m => m.name), senderKnown: !!threadTarget,
          bulk: !!lastO.unsubscribe || /(^|[._-])(no-?reply|do-?not-?reply|newsletter|news|marketing|notifications?|mailer)([._-]|@)/i.test(parseAddr(lastO.from).email) });
        if (!looksSuspicious(r)) return null;
        return (
          <div role="alert" style={{ marginBottom: 12, padding: '11px 14px', background: 'var(--k-fef2f2)', border: '1px solid #fca5a5', borderRadius: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 800, color: 'var(--k-991b1b)' }}>⚠ This email looks suspicious — it may be a scam</span>
              <button type="button" onClick={() => setDismissedWarn(true)} style={{ border: 'none', background: 'none', color: 'var(--k-6b7280)', fontSize: 12, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }} title="Hide this warning for this conversation">Hide</button>
            </div>
            <ul style={{ margin: '6px 0 6px 18px', padding: 0, fontSize: 13, color: 'var(--k-374151)', lineHeight: 1.5 }}>{r.reasons.map((x, k) => <li key={k}>{x}</li>)}</ul>
            <div style={{ fontSize: 12.5, color: 'var(--k-991b1b)', fontWeight: 600, lineHeight: 1.5 }}>
              Don’t reply, click links, open attachments or give out a phone number.{threadTarget ? ' This sender is in your CRM, so their account may be hacked — call them on a number you already have.' : ''} Not sure? Forward it to Zack.
            </div>
          </div>
        );
      })()}
      {!threadTarget && msgs && (() => {
        const lastM = msgs[msgs.length - 1], u = [...msgs].reverse().find(m => m.unsubscribe)?.unsubscribe, f = parseAddr(lastM.from);
        const bulk = !!u || /(^|[._-])(no-?reply|do-?not-?reply|newsletter|news|marketing|notifications?|mailer)([._-]|@)/i.test(f.email);
        if (!bulk || !f.email || (me && f.email.toLowerCase() === me)) return null;
        const skip = async () => {
          if (!(await confirmDialog(`Make future mail from ${f.email} skip your inbox? It will still be in All Mail and searchable — nothing is deleted. You can undo this in Gmail’s settings → Filters.`, { confirmLabel: 'Skip inbox' }))) return;
          try {
            const r = await fetch('/api/gmail/filters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: f.email, account: p.account ?? undefined }) });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) { p.notify(j.error ?? 'Could not create the filter.'); return; }
            p.notify(j.existed ? `Mail from ${f.email} already skips your inbox` : `Done — future mail from ${f.email} skips your inbox`);
            if (p.canModify && p.box === 'inbox') p.onAct('archive');
          } catch { p.notify('Could not reach Gmail — try again.'); }
        };
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12, padding: '9px 12px', background: 'var(--k-f9fafb)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10 }}>
            <span style={{ flex: '1 1 200px', minWidth: 0, fontSize: 13, color: 'var(--k-374151)' }}>📰 This looks like automated mail from <b>{f.email}</b>.</span>
            {u && <a href={u} target="_blank" rel="noopener noreferrer" style={{ ...btn, display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }} title="Opens the sender’s own unsubscribe page in a new tab">Unsubscribe ↗</a>}
            <button type="button" style={btn} onClick={() => void skip()} title="Create a Gmail filter so this sender never lands in your inbox">Skip inbox from now on</button>
          </div>
        );
      })()}
      {summary && (
        <div style={{ marginBottom: 12, padding: '12px 14px', background: 'var(--k-f5f3ff)', border: '1px solid var(--k-ddd6fe)', borderRadius: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-6d28d9)' }}>✨ Summary</span>
            <span style={{ flex: 1 }} />
            <button type="button" onClick={() => { void navigator.clipboard?.writeText(summary).then(() => p.notify('Summary copied')).catch(() => {}); }} style={{ border: 'none', background: 'none', color: 'var(--k-6d28d9)', fontSize: 12, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>Copy</button>
            <button type="button" aria-label="Close summary" onClick={() => setSummary(null)} style={{ border: 'none', background: 'none', color: 'var(--k-6b7280)', fontSize: 15, cursor: 'pointer' }}>✕</button>
          </div>
          <div style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--k-111)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{summary}</div>
          <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 6 }}>AI-written from this conversation — check the details before you rely on them.</div>
        </div>
      )}
      {last && me && parseAddr(last.from).email.toLowerCase() === me && ageDays(last.date) >= 3 && !parseAddr(last.to).email.toLowerCase().includes(me) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, padding: '9px 12px', background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)', borderRadius: 10 }}>
          <span style={{ flex: '1 1 220px', minWidth: 0, fontSize: 13, color: 'var(--k-92400e)', fontWeight: 600 }}>⏳ No reply yet — you sent the last message {ageDays(last.date)} days ago.</span>
          <button type="button" style={{ ...btn, background: '#c9922c', color: '#fff', border: 'none' }} onClick={() => p.onReply(last, p.t.id, false, p.account)}>↩ Follow up</button>
        </div>
      )}
      {msgs === null && <div style={{ color: 'var(--k-9ca3af)', fontSize: 14, padding: 24 }}>Opening conversation…</div>}
      {err && <div style={{ color: 'var(--k-dc2626)', fontSize: 13, marginBottom: 10 }}>{err}</div>}
      {chrono.length > 1 && (
        <div style={p.isMobile ? { display: 'flex', alignItems: 'center', gap: 8, margin: '2px 0 12px', padding: '0 2px' } : { position: 'sticky', top: p.embedded ? 0 : 58, zIndex: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', margin: '0 0 10px', padding: '6px 8px', background: 'var(--k-f9fafb)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, boxShadow: '0 10px 0 var(--k-fff)' }}>
          <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--k-374151)', marginRight: 2 }}>{p.embedded ? chrono.length : `${chrono.length} messages`}</span>
          {p.isMobile ? null : chrono.length <= (p.embedded ? 6 : 14) ? (
            <div role="group" aria-label="Jump to a message" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {ordered.map(m => {
                const n = chrono.findIndex(x => x.id === m.id) + 1, open = !folded.has(m.id), isCur = cur !== null && ordered[cur]?.id === m.id, f = parseAddr(m.from);
                return (
                  <button key={m.id} type="button" onClick={() => goTo(m.id)} title={`${n}. ${(me && f.email.toLowerCase() === me) ? 'Me' : (f.name || f.email)} · ${when(m.date)}`} aria-label={`Go to message ${n}`}
                    style={{ position: 'relative', minWidth: 28, height: 28, padding: '0 6px', borderRadius: 14, fontSize: 12, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif",
                      border: `1px solid ${isCur ? '#c9922c' : 'var(--k-e5e7eb)'}`, background: open ? 'var(--k-111)' : 'var(--k-fff)', color: open ? '#fff' : 'var(--k-374151)', boxShadow: isCur ? '0 0 0 2px rgba(201,146,44,.35)' : 'none' }}>
                    {n}{m.unread && <span aria-label="Unread" style={{ position: 'absolute', top: -2, right: -2, width: 8, height: 8, borderRadius: 4, background: '#c9922c', border: '1.5px solid var(--k-fff)' }} />}
                  </button>
                );
              })}
            </div>
          ) : (
            <select aria-label="Jump to a message" value="" onChange={e => { if (e.target.value) goTo(e.target.value); }} style={{ height: 30, borderRadius: 8, border: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, padding: '0 8px', maxWidth: 220 }}>
              <option value="">Jump to…</option>
              {ordered.map(m => { const n = chrono.findIndex(x => x.id === m.id) + 1, f = parseAddr(m.from); return <option key={m.id} value={m.id}>{n}. {(me && f.email.toLowerCase() === me) ? 'Me' : (f.name || f.email)} · {when(m.date)}</option>; })}
            </select>
          )}
          <span style={{ flex: 1 }} />
          <button type="button" onClick={toggleAll} title="Open or fold every message (o)" style={{ height: p.isMobile ? 38 : 30, padding: p.isMobile ? '0 14px' : '0 10px', border: '1px solid var(--k-e5e7eb)', borderRadius: p.isMobile ? 19 : 8, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: p.isMobile ? 13.5 : 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{allOpen ? (p.embedded ? '▴ Fold' : '▴ Collapse all') : (p.embedded ? '▾ Open' : '▾ Expand all')}</button>
          <button type="button" onClick={flip} title="Which end of the conversation comes first" style={{ height: p.isMobile ? 38 : 30, padding: p.isMobile ? '0 14px' : '0 10px', border: '1px solid var(--k-e5e7eb)', borderRadius: p.isMobile ? 19 : 8, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: p.isMobile ? 13.5 : 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{newestFirst ? (p.embedded ? '↑ Newest' : '↑ Newest first') : (p.embedded ? '↓ Oldest' : '↓ Oldest first')}</button>
        </div>
      )}
      {newestFirst && quickEl && <div style={{ marginBottom: 10 }}>{quickEl}</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: p.isMobile ? 12 : 10 }}>
        {ordered.map(m => {
          const num = chrono.findIndex(x => x.id === m.id) + 1; // its place in the conversation (1 = first)
          const from = parseAddr(m.from);
          const name = from.name || from.email;
          const mine = !!me && from.email.toLowerCase() === me;
          const isFolded = folded.has(m.id);
          const match = from.email ? p.contactFor(from.email) : null;
          if (isFolded && p.isMobile) {
            const preview = cleanPreview(m.text).slice(0, 160);
            return (
              <div key={m.id} id={`gm-msg-${m.id}`} role="button" tabIndex={0} aria-expanded={false} aria-label={`Message ${num} of ${chrono.length} from ${mine ? 'me' : name} — open`}
                onClick={() => { setFolded(prev => { const n = new Set(prev); n.delete(m.id); return n; }); setCur(ordered.findIndex(x => x.id === m.id)); }}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFolded(prev => { const n = new Set(prev); n.delete(m.id); return n; }); } }}
                style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '14px', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderLeft: m.unread ? '4px solid #c9922c' : '1px solid var(--k-e5e7eb)', borderRadius: 18, boxShadow: '0 1px 2px rgba(0,0,0,.05), 0 8px 18px rgba(0,0,0,.05)', cursor: 'pointer', scrollMarginTop: 12 }}>
                <Avatar name={name} email={from.email} size={44} warm={!!match} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                    <span style={{ fontSize: 15.5, fontWeight: m.unread ? 800 : 700, color: 'var(--k-111)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{mine ? 'Me' : name}</span>
                    {m.attachments.length > 0 && <span aria-label="Has attachments" style={{ fontSize: 12 }}>📎</span>}
                    <span style={{ fontSize: 12.5, color: 'var(--k-9ca3af)', flexShrink: 0 }}>{when(m.date)}</span>
                  </div>
                  <div style={{ fontSize: 14, color: 'var(--k-6b7280)', marginTop: 3, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' }}>{preview || 'Mostly links and pictures — tap to read'}</div>
                </div>
              </div>
            );
          }
          if (isFolded) {
            return (
              <div key={m.id} id={`gm-msg-${m.id}`} role="button" tabIndex={0} aria-expanded={false} aria-label={`Message ${num} of ${chrono.length} from ${mine ? 'me' : name} — open`}
                onClick={() => { setFolded(prev => { const n = new Set(prev); n.delete(m.id); return n; }); setCur(ordered.findIndex(x => x.id === m.id)); }}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFolded(prev => { const n = new Set(prev); n.delete(m.id); return n; }); } }}
                style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '10px 14px', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, cursor: 'pointer', scrollMarginTop: p.isMobile ? 12 : p.embedded ? 64 : 122 }}>
                <span aria-hidden style={{ fontSize: 11, color: 'var(--k-6b7280)', width: 12, flexShrink: 0 }}>▸</span>
                <span aria-hidden title={`Message ${num} of ${chrono.length}`} style={{ minWidth: 20, height: 20, borderRadius: 10, background: 'var(--k-f3f4f6)', color: 'var(--k-6b7280)', fontSize: 11, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{num}</span>
                <Avatar name={name} email={from.email} size={26} />
                <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', flexShrink: 0 }}>{mine ? 'Me' : name}</span>
                <span style={{ fontSize: 13, color: 'var(--k-9ca3af)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.text.replace(/\s+/g, ' ').replace(/^Sent to .{0,400}? — reply to include everyone\.\s*/i, '').slice(0, 140)}</span>
                {m.attachments.length > 0 && <span aria-label="Has attachments" style={{ fontSize: 12 }}>📎</span>}
                <span style={{ fontSize: 12, color: 'var(--k-9ca3af)', flexShrink: 0 }}>{when(m.date)}</span>
              </div>
            );
          }
          const showDetails = details.has(m.id);
          const other = mine ? parseAddr(m.to) : from;
          const target = other.email ? p.contactFor(other.email) : null;
          return (
            <div key={m.id} id={`gm-msg-${m.id}`} style={{ background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: p.isMobile ? 18 : 12, padding: p.isMobile ? '16px 14px' : '14px 16px', boxShadow: p.isMobile ? '0 2px 4px rgba(0,0,0,.06), 0 12px 28px rgba(0,0,0,.08)' : '0 1px 2px rgba(0,0,0,.04)', scrollMarginTop: p.isMobile ? 12 : p.embedded ? 64 : 122 }}>
              <div style={{ display: 'flex', gap: '8px 12px', alignItems: 'flex-start', marginBottom: 12, flexWrap: 'wrap' }}>
                <Avatar name={name} email={from.email} size={40} warm={!!match} />
                <div style={{ flex: '1 1 190px', minWidth: 0 }}>
                  <div onClick={() => setFolded(prev => new Set(prev).add(m.id))} title="Fold this message" style={{ cursor: 'pointer' }}>
                    <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--k-111)' }}>{mine ? 'Me' : name}</span>
                    <span style={{ fontSize: 12.5, color: 'var(--k-9ca3af)', display: 'block', overflowWrap: 'anywhere' }}>&lt;{from.email}&gt;</span>
                  </div>
                  <button type="button" onClick={() => setDetails(prev => { const n = new Set(prev); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} aria-expanded={showDetails}
                    style={{ background: 'none', border: 'none', padding: 0, marginTop: 2, cursor: 'pointer', fontSize: 12.5, color: 'var(--k-6b7280)', fontFamily: "'DM Sans',sans-serif", textAlign: 'left' }}>
                    {toSummary(m)} <span style={{ fontSize: 10 }}>{showDetails ? '▴' : '▾'}</span>
                  </button>
                  {openedBy(m) && <div style={{ marginTop: 3, fontSize: 12, fontWeight: 600, color: opensV.get(m.id)?.opened ? 'var(--k-065f46)' : 'var(--k-9ca3af)' }}>👁 {openedBy(m)}</div>}
                  {showDetails && (
                    <div style={{ marginTop: 6, padding: '8px 10px', background: 'var(--k-f9fafb)', border: '1px solid var(--k-eef0f2)', borderRadius: 8, fontSize: 12.5, color: 'var(--k-374151)', display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '3px 10px', overflowWrap: 'anywhere' }}>
                      <span style={{ color: 'var(--k-9ca3af)' }}>From</span><span>{m.from}</span>
                      <span style={{ color: 'var(--k-9ca3af)' }}>To</span><span>{m.to || '—'}</span>
                      {m.cc && <><span style={{ color: 'var(--k-9ca3af)' }}>Cc</span><span>{m.cc}</span></>}
                      <span style={{ color: 'var(--k-9ca3af)' }}>Date</span><span>{whenLong(m.date)}</span>
                      {openedBy(m) && <><span style={{ color: 'var(--k-9ca3af)' }}>Opens</span><span>{openedBy(m)}</span></>}
                    </div>
                  )}
                  {match && (
                    <button type="button" onClick={() => (match.kind === 'deal' ? p.onOpenDeal(match.id) : p.onOpenContact(match.id))}
                      style={{ marginTop: 5, background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'var(--k-a06a12)', fontWeight: 700, fontFamily: "'DM Sans',sans-serif", display: 'block' }}>
                      {match.kind === 'deal' ? '💼 Deal' : '👤 Contact'} · {match.label} →
                    </button>
                  )}
                </div>
                <div style={{ flex: '0 1 auto', marginLeft: 'auto', textAlign: 'right', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    {chrono.length > 1 && <span title={`Message ${num} of ${chrono.length}`} style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-6b7280)', background: 'var(--k-f3f4f6)', borderRadius: 10, padding: '0 7px' }}>{num}/{chrono.length}</span>}
                    <span style={{ fontSize: 12, color: 'var(--k-9ca3af)' }} title={whenLong(m.date)}>{p.isMobile || p.embedded ? when(m.date) : whenLong(m.date)}</span>
                    {chrono.length > 1 && <button type="button" aria-expanded aria-label="Collapse this message" title="Collapse this message" onClick={() => setFolded(prev => new Set(prev).add(m.id))}
                      style={{ width: 26, height: 26, border: '1px solid var(--k-e5e7eb)', borderRadius: 7, background: 'var(--k-fff)', color: 'var(--k-6b7280)', cursor: 'pointer', fontSize: 12, padding: 0 }}>▴</button>}
                  </span>
                  {opensV.has(m.id) && (opensV.get(m.id)!.opened
                    ? <span title={openedBy(m) || (opensV.get(m.id)!.last ? `Last opened ${whenLong(new Date(opensV.get(m.id)!.last!).getTime())}` : 'Opened')} style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--k-065f46)', background: 'var(--k-d1fae5)', borderRadius: 10, padding: '1px 8px' }}>{openChip(m)}</span>
                    : <span style={{ fontSize: 11.5, color: 'var(--k-9ca3af)', background: 'var(--k-f3f4f6)', borderRadius: 10, padding: '1px 8px' }}>Not opened</span>)}
                </div>
              </div>
              <div style={{ borderTop: '1px solid var(--k-f0f0f0)', paddingTop: 12 }}><MessageFrame html={m.html} /></div>
              {m.attachments.length > 0 && (
                <div style={{ marginTop: 14 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 6 }}>{m.attachments.length} attachment{m.attachments.length === 1 ? '' : 's'}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {m.attachments.map(a => {
                      const key = `${m.id}:${a.part}`;
                      return (
                        <div key={a.part} style={{ display: 'inline-flex', alignItems: 'stretch', maxWidth: '100%', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, background: 'var(--k-f9fafb)', overflow: 'hidden' }}>
                          <button type="button" onClick={() => void openAtt(m, a)} disabled={busy === key} title={previewable(a.mime) || viewable(a) ? `Open ${a.name}` : `Download ${a.name}`}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: p.isMobile ? 44 : 34, padding: '0 11px', background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, color: 'var(--k-374151)', fontFamily: "'DM Sans',sans-serif", minWidth: 0 }}>
                            <span aria-hidden>{busy === key ? '⏳' : isInvite(a) ? '📅' : /pdf/i.test(a.mime) ? '📕' : /^image\//i.test(a.mime) ? '🖼️' : /sheet|excel|csv/i.test(a.mime) ? '📊' : /word|document/i.test(a.mime) ? '📃' : '📎'}</span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, fontWeight: 600 }}>{a.name}</span>
                            <span style={{ color: 'var(--k-9ca3af)', flexShrink: 0 }}>{fmtBytes(a.size)}</span>
                          </button>
                          {isInvite(a) && (
                            <button type="button" disabled={busy === key} onClick={() => void addInvite(m, a)} title="Add this meeting to your Google Calendar"
                              style={{ padding: '0 11px', border: 'none', borderLeft: '1px solid var(--k-e5e7eb)', background: 'var(--k-fffbeb)', cursor: 'pointer', fontSize: 12.5, fontWeight: 700, color: 'var(--k-92400e)', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap', minHeight: p.isMobile ? 44 : 34 }}>📅 Add to calendar</button>
                          )}
                          {target?.kind === 'deal' && /\.(pdf|docx?|jpe?g|png|webp)$/i.test(a.name) && (
                            <button type="button" disabled={busy === key || savedAtt.has(key)} onClick={() => void saveToDeal(m, a, target)} aria-label={`Save ${a.name} to ${target.label}’s Docs`} title={`Save to ${target.label}’s Docs`}
                              style={{ minWidth: p.isMobile ? 44 : 34, padding: '0 9px', border: 'none', borderLeft: '1px solid var(--k-e5e7eb)', background: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 700, color: savedAtt.has(key) ? 'var(--k-065f46)' : 'var(--k-a06a12)', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap' }}>{savedAtt.has(key) ? '✓ Saved' : '📁 Docs'}</button>
                          )}
                          {(previewable(a.mime) || viewable(a)) && (
                            <button type="button" onClick={() => void openAtt(m, a, true)} aria-label={`Download ${a.name}`} title="Download"
                              style={{ width: p.isMobile ? 44 : 34, border: 'none', borderLeft: '1px solid var(--k-e5e7eb)', background: 'none', cursor: 'pointer', fontSize: 14, color: 'var(--k-6b7280)' }}>⬇</button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                <button type="button" style={btn} onClick={() => p.onReply(m, p.t.id, false, p.account)}>↩ Reply</button>
                <button type="button" style={btn} onClick={() => p.onReply(m, p.t.id, true, p.account)}>↩↩ Reply all</button>
                <button type="button" style={btn} onClick={() => p.onForward(m, p.t.id, p.account)}>↪ Forward</button>
                {other.email && (target ? (
                  <button type="button" disabled={working === m.id || filed.has(m.id)} style={{ ...btn, marginLeft: p.isMobile ? 0 : 'auto' }} onClick={() => void fileTo(m, target)}
                    title="Copy this message onto the card so the team sees it there">{filed.has(m.id) ? '✓ Filed' : working === m.id ? 'Filing…' : `📁 File to ${target.label.length > 22 ? target.label.slice(0, 21) + '…' : target.label}`}</button>
                ) : (
                  <button type="button" disabled={working === m.id} style={{ ...btn, marginLeft: p.isMobile ? 0 : 'auto' }} onClick={() => void addContact(m, other.email, other.name)}
                    title="Create a CRM contact for this address, then you can file the email on it">{working === m.id ? 'Adding…' : '＋ Add contact'}</button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {!newestFirst && quickEl}
    </div>
  );
}
