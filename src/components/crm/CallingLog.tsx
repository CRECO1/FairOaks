'use client';
// Calling Log — every call the brokerage sees, in one list: Talkroute calls and
// voicemails (pulled from its API + pushed by its webhooks), calls the AI voice
// bot answered on the Twilio line, and calls agents log by hand. The point is the
// follow-up queue: who still needs a call back, and what they wanted.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CallWrapUp, { outcomeMeta } from '@/components/crm/CallWrapUp';
import MentionTextarea, { parseMentionIds } from '@/components/crm/MentionTextarea';
import type { TagListing } from '@/lib/listing-tags';
import WrapUpQueue from '@/components/crm/WrapUpQueue';
import CallbackTimeMenu from '@/components/crm/CallbackTimeMenu';
import QuickText from '@/components/crm/QuickText';
import BlockedNumbersPanel from '@/components/crm/BlockedNumbersPanel';
import { formatCentral } from '@/lib/callback-time';
import { useRememberedState } from '@/lib/view-memory';
import Skeleton from '@/components/crm/Skeleton';

export interface CallRow {
  id: string; source: string; kind: string; direction: string; result: string | null;
  from_number: string | null; to_number: string | null; caller_name: string | null;
  contact_id: string | null; contact?: { id: string; name: string; business_name?: string | null; type?: string | null } | null;
  deal_id: string | null; started_at: string; duration_sec: number | null; has_recording: boolean;
  transcript: string | null; summary: string | null; intent: string | null; callback_number: string | null;
  needs_follow_up: boolean; follow_up_due: string | null; follow_up_assignee: string | null; assignee_name?: string | null;
  handled_at: string | null; handled_by: string | null; handled_by_name?: string | null;
  notes: string | null; ai_meta: Record<string, unknown> | null; created_at: string;
  outcome?: string | null; wrapped_at?: string | null; wrapped_by_name?: string | null; answered_by_name?: string | null; answered_by_bot?: boolean;
  blocked?: { id: string; source: string; reason: string | null } | null;
  history?: { prior: number; first_at: string; reached: boolean; last: { at: string; label: string; by: string | null; note: string | null } } | null;
}
interface Agent { id: string; first_name: string; last_name: string }
interface Stats { today: number; week: number; bot: number; missed: number; voicemail: number; follow_up: number; overdue: number; wrapup?: number }
interface Settings {
  business_unit: string; enabled: boolean; bot_name: string; company_name: string | null; greeting: string | null; instructions: string | null;
  transfer_number: string | null; notify_emails: string[]; twilio_number: string | null; talkroute_numbers: string[];
  missed_call_assignee?: string | null;
}
interface Connection { talkroute: boolean; talkroute_webhook_secret: boolean; twilio: boolean; anthropic: boolean; twilio_voice_url: string; twilio_status_url: string; talkroute_webhook_url: string }
interface Turn { id: string; role: 'bot' | 'caller'; text: string; created_at: string }
interface TextMsg { id: string; conversation_id: string; direction: 'inbound' | 'outbound'; from_number: string | null; to_number: string | null; body: string | null; attachments: Array<{ id: string; fileType?: string; link?: string }> | null; sent_at: string; sent_by: string | null; needs_follow_up: boolean; handled_at: string | null }
interface Thread { conversation_id: string; number: string | null; our_number: string | null; contact_id: string | null; contact?: { id: string; name: string; type?: string | null } | null; last: TextMsg; count: number; unanswered: boolean; inbound_count: number }

interface Props {
  authToken?: string; showToast?: (m: string) => void; isAdmin?: boolean; isSuperAdmin?: boolean; businessUnit: string;
  onOpenContact?: (contactId: string) => void; agents?: Agent[];
  /** Properties for the # picker in call notes (silent tag: which property the caller asked about). */
  listings?: TagListing[];
  /** Teammates @tagged in a call note — parent creates the notification. */
  onMention?: (ids: string[], call: { id: string; caller_name?: string | null; from_number?: string | null }, note: string) => void;
  /** A bell / alert tap points at one call: open it, scroll to it, flash it. */
  focusCallId?: string | null; onFocusDone?: () => void;
  /** The dashboard's "texts waiting for a reply" card: land on the Texts view showing only those threads, then call onTextsOpened. */
  openTexts?: boolean; onTextsOpened?: () => void;
}

const auth = (t?: string): Record<string, string> => (t ? { Authorization: `Bearer ${t}` } : {});
const mini: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: 'var(--k-374151)', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 7, padding: '8px 12px', minHeight: 36, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: "'DM Sans',sans-serif" };
const chip: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: 'var(--k-a06a12)', background: 'var(--k-fffdf6)', border: '1px solid var(--k-e6d3a2)', borderRadius: 6, padding: '4px 9px', minHeight: 30, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: "'DM Sans',sans-serif" };
const input: React.CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, fontSize: 13, fontFamily: "'DM Sans',sans-serif" };
const label: React.CSSProperties = { fontSize: 11, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 4, display: 'block' };

function pretty(n: string | null | undefined): string {
  const d = String(n ?? '').replace(/\D/g, '');
  const t = d.length > 10 ? d.slice(-10) : d;
  return t.length === 10 ? `(${t.slice(0, 3)}) ${t.slice(3, 6)}-${t.slice(6)}` : (n || 'Unknown');
}
function when(iso: string): string {
  const d = new Date(iso), now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today ${time}`;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`;
}
const dur = (s: number | null) => s == null ? '' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;

function kindIcon(c: CallRow): string {
  if (c.source === 'voicebot') return '🤖';
  if (c.kind === 'voicemail') return '📼';
  return c.direction === 'outbound' ? '📤' : '📞';
}
function resultBadge(c: CallRow): { text: string; bg: string; fg: string } {
  const r = c.result ?? '';
  if (r === 'blocked') return { text: '🚫 Blocked', bg: 'var(--k-fee2e2)', fg: 'var(--k-991b1b)' };
  if (c.source === 'voicebot') return r === 'in_progress' ? { text: 'On the line', bg: 'var(--k-dbeafe)', fg: 'var(--k-1d4ed8)' } : { text: 'Bot answered', bg: 'var(--k-ede9fe)', fg: 'var(--k-6d28d9)' };
  if (c.kind === 'voicemail') return { text: 'Voicemail', bg: 'var(--k-fef3c7)', fg: 'var(--k-92400e)' };
  if (r === 'missed') return { text: 'Missed', bg: 'var(--k-fee2e2)', fg: 'var(--k-b91c1c)' };
  if (r === 'left_voicemail') return { text: 'We left a voicemail', bg: 'var(--k-fef3c7)', fg: 'var(--k-92400e)' };
  if (r === 'no_answer') return { text: 'We called · no answer', bg: 'var(--k-f3f4f6)', fg: 'var(--k-6b7280)' };
  if (r === 'wrong_number') return { text: 'Wrong number', bg: 'var(--k-fee2e2)', fg: 'var(--k-991b1b)' };
  if (r === 'answered') return { text: c.direction === 'outbound' ? 'Outbound' : 'Answered', bg: 'var(--k-dcfce7)', fg: 'var(--k-15803d)' };
  if (r === 'hangup') return c.direction !== 'outbound' && c.duration_sec != null && c.duration_sec < 60 ? { text: 'Gave up waiting', bg: 'var(--k-ffedd5)', fg: '#9a3412' } : { text: 'Hung up', bg: 'var(--k-f3f4f6)', fg: 'var(--k-6b7280)' };
  return { text: r || (c.direction === 'outbound' ? 'Outbound' : 'Call'), bg: 'var(--k-f3f4f6)', fg: 'var(--k-6b7280)' };
}

// Compact "2h" / "3d" from a millisecond gap — never blank, floors at 1m.
function rel(ms: number): string {
  const mins = Math.max(1, Math.round(Math.abs(ms) / 60000));
  const h = Math.floor(mins / 60), d = Math.floor(h / 24);
  return d >= 1 ? `${d}d` : h >= 1 ? `${h}h` : `${mins}m`;
}
// A due call-back reads as "Due in 2h" or, once past, "Overdue 1d".
function dueInfo(c: CallRow): { label: string; overdue: boolean } | null {
  if (!c.follow_up_due) return null;
  const diff = new Date(c.follow_up_due).getTime() - Date.now();
  return { label: diff < 0 ? `Overdue ${rel(diff)}` : `Due in ${rel(diff)}`, overdue: diff < 0 };
}
// How long the caller has waited since the call, for an undated call-back.
const waiting = (c: CallRow) => rel(Date.now() - new Date(c.started_at).getTime());
// <input type="datetime-local"> works in local time; convert both ways without UTC drift.
const toLocalInput = (iso: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocalInput = (v: string): string | null => (v ? new Date(v).toISOString() : null);
// A real conversation with a number that is not on any contact card yet — worth saving as a contact.
const callNumberOf = (c: CallRow) => c.callback_number || (c.direction === 'outbound' ? c.to_number : c.from_number) || '';
const last10Digits = (n: string) => n.replace(/\D/g, '').slice(-10);
const isNewCaller = (c: CallRow) => !c.contact && !c.contact_id && c.outcome !== 'spam' && last10Digits(callNumberOf(c)).length === 10
  && (c.result === 'answered' || c.kind === 'bot' || c.kind === 'voicemail' || !!c.summary);
// A conversation someone had (answered or outbound) that has no wrap-up yet.
const needsWrap = (c: CallRow) => c.source === 'talkroute' && c.kind === 'call' && !c.wrapped_at && !c.answered_by_bot
  && ((c.direction !== 'outbound' && c.result === 'answered') || c.direction === 'outbound');
// Quick due presets, in local time.
function preset(kind: 'hour' | 'eod' | 'tmrw'): string {
  const d = new Date();
  if (kind === 'hour') d.setTime(d.getTime() + 3600_000);
  else if (kind === 'eod') d.setHours(17, 0, 0, 0);
  else { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  return d.toISOString();
}

export default function CallingLog({ authToken, showToast, isAdmin, isSuperAdmin, businessUnit, onOpenContact, agents = [], listings, onMention, focusCallId, onFocusDone, openTexts, onTextsOpened }: Props) {
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useRememberedState<'all' | 'follow_up' | 'voicemail' | 'bot' | 'missed' | 'texts' | 'wrapup' | 'newcaller'>('calls-filter', 'all', ['all', 'follow_up', 'voicemail', 'bot', 'missed', 'texts', 'wrapup', 'newcaller']);
  const [wrapFor, setWrapFor] = useState<string | null>(null);   // call id whose wrap-up panel is open
  const [queueOpen, setQueueOpen] = useState(false);               // the wrap-up queue (step through calls needing a note)
  const [showInternal, setShowInternal] = useState(false);          // calls between us / the team's phones
  const [internalHidden, setInternalHidden] = useState(0);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [textFor, setTextFor] = useState<string | null>(null);   // call id whose office-line text box is open
  const [textsNeedReply, setTextsNeedReply] = useState(false);   // within the Texts view: only unanswered
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [thread, setThread] = useState<Record<string, TextMsg[]>>({});
  const [reply, setReply] = useState<Record<string, string>>({});
  const [q, setQ] = useState('');
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [turns, setTurns] = useState<Record<string, Turn[]>>({});
  const [audio, setAudio] = useState<Record<string, string>>({});      // call id → object URL
  const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});
  const [showSetup, setShowSetup] = useState(false);
  const [showBlocked, setShowBlocked] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [cbMenu, setCbMenu] = useState<string | null>(null);   // call id whose 🔔 time menu is open
  const [settings, setSettings] = useState<Settings | null>(null);
  const [conn, setConn] = useState<Connection | null>(null);
  const [knowledge, setKnowledge] = useState<{ configured: boolean; count: number; titles: string[] } | null>(null);
  const [draft, setDraft] = useState<Partial<Settings> & { notify_emails_text?: string; talkroute_numbers_text?: string }>({});
  const [manual, setManual] = useState({ number: '', caller_name: '', direction: 'inbound', summary: '', needs_follow_up: false });
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [qLive, setQLive] = useState('');

  const loadThreads = useCallback(async () => {
    try {
      const params = new URLSearchParams({ days: String(days), business_unit: businessUnit });
      if (q) params.set('q', q);
      const j = await fetch(`/api/crm/texts?${params}`, { headers: auth(authToken) }).then(r => r.json());
      setThreads(Array.isArray(j.threads) ? j.threads : []);
    } catch { setThreads([]); }
  }, [authToken, days, q, businessUnit]);
  useEffect(() => { loadThreads(); }, [loadThreads]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ filter: filter === 'texts' || filter === 'newcaller' ? 'all' : filter, days: String(days), business_unit: businessUnit });
      if (q) params.set('q', q);
      if (showInternal) params.set('include_internal', '1');
      const j = await fetch(`/api/crm/calls?${params}`, { headers: auth(authToken) }).then(r => r.json());
      setCalls(Array.isArray(j.calls) ? j.calls : []);
      setInternalHidden(Number(j.internal_hidden) || 0);
    } catch { setCalls([]); }
    finally { setLoading(false); }
    try {
      const sj = await fetch(`/api/crm/calls?stats=1&business_unit=${businessUnit}`, { headers: auth(authToken) }).then(r => r.json());
      setStats(sj.stats ?? null);
    } catch { /* list is the point */ }
  }, [authToken, filter, days, q, businessUnit, showInternal]);
  useEffect(() => { load(); }, [load]);
  // Jump to the call a notification points at. If it is not in the current list (older than the window, or a filter hides it), widen once.
  const widened = useRef(false);
  useEffect(() => { if (!focusCallId) widened.current = false; }, [focusCallId]);
  useEffect(() => {
    if (!focusCallId || loading) return;
    if (calls.some(x => x.id === focusCallId)) {
      setOpen(focusCallId);
      setTimeout(() => {
        const el = document.getElementById(`call-${focusCallId}`);
        if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.animate([{ boxShadow: '0 0 0 4px rgba(201,146,44,.9)' }, { boxShadow: '0 0 0 0 rgba(201,146,44,0)' }], { duration: 2200 }); }
      }, 150);
      onFocusDone?.();
    } else if (!widened.current) {
      widened.current = true; setFilter('all'); setQ(''); setDays(365); setShowInternal(true);
    } else { onFocusDone?.(); }
  }, [focusCallId, calls, loading, onFocusDone]);
  // Sent here from the dashboard's "texts waiting" card: show the Texts view, only the threads waiting on a reply.
  useEffect(() => { if (!openTexts) return; setFilter('texts'); setTextsNeedReply(true); onTextsOpened?.(); }, [openTexts, onTextsOpened, setFilter]);
  // The "How did the call go?" prompt logs calls from anywhere in the CRM — refresh when it does.
  useEffect(() => { const h = () => load(); window.addEventListener('crm:calls-changed', h); return () => window.removeEventListener('crm:calls-changed', h); }, [load]);

  const loadSettings = useCallback(async () => {
    try {
      const j = await fetch(`/api/crm/calls/settings?business_unit=${businessUnit}`, { headers: auth(authToken) }).then(r => r.json());
      if (j.settings) { setSettings(j.settings); setDraft({ ...j.settings, notify_emails_text: (j.settings.notify_emails || []).join(', '), talkroute_numbers_text: (j.settings.talkroute_numbers || []).join(', ') }); }
      if (j.connection) setConn(j.connection);
      if (j.listings) setKnowledge(j.listings);
    } catch { /* setup panel just shows unknown */ }
  }, [authToken, businessUnit]);
  useEffect(() => { loadSettings(); }, [loadSettings]);

  // Debounced search so typing a name doesn't hammer the API.
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setQ(qLive.trim()), 350);
    return () => { if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [qLive]);

  const nothingConnected = conn && !conn.talkroute && !conn.twilio;

  async function patch(c: CallRow, body: Record<string, unknown>, okMsg?: string) {
    setBusy(c.id);
    try {
      const r = await fetch(`/api/crm/calls?id=${c.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not update'); return; }
      setCalls(cs => cs.map(x => x.id === c.id ? { ...x, ...j.call, contact: x.contact } : x));
      if (okMsg) showToast?.(okMsg);
      // Counts moved.
      fetch(`/api/crm/calls?stats=1&business_unit=${businessUnit}`, { headers: auth(authToken) }).then(r => r.json()).then(sj => sj.stats && setStats(sj.stats)).catch(() => {});
    } finally { setBusy(null); }
  }

  // Assign a call-back to an agent. The PATCH echoes the id but not the name, so
  // set the name locally from the agent list we already have.
  async function assign(c: CallRow, agentId: string) {
    setCalls(cs => cs.map(x => x.id === c.id ? { ...x, follow_up_assignee: agentId || null, assignee_name: agentName(agentId || null) } : x));
    await patch(c, { follow_up_assignee: agentId || null }, agentId ? `Assigned to ${agentName(agentId)} ✓` : 'Unassigned');
  }
  // Set (or clear) when the call-back is due.
  // A time an agent picks is a chosen call-back time: the reminder fires then, not on the 30-min / 2-hr cadence.
  async function setDue(c: CallRow, iso: string | null) {
    await patch(c, { follow_up_due: iso, callback_chosen: !!iso }, iso ? 'Call-back scheduled ✓' : 'Due time cleared');
  }
  // 🔔 menu pick: flag the call as a call-back and, unless "no time", set when to be reminded.
  async function flagWithTime(c: CallRow, iso: string | null) {
    setCbMenu(null);
    await patch(c, iso ? { needs_follow_up: true, follow_up_due: iso, callback_chosen: true } : { needs_follow_up: true }, iso ? `Reminder set for ${formatCentral(iso)} ✓` : 'Flagged for a call back ✓');
  }

  async function toggleOpen(c: CallRow) {
    if (open === c.id) { setOpen(null); return; }
    setOpen(c.id);
    if (c.source === 'voicebot' && !turns[c.id]) {
      try {
        const j = await fetch(`/api/crm/calls?turns=${c.id}`, { headers: auth(authToken) }).then(r => r.json());
        setTurns(t => ({ ...t, [c.id]: j.turns ?? [] }));
      } catch { /* transcript text still shows */ }
    }
  }

  // The audio route needs the Bearer token, which an <audio src> can't send — so fetch it and play a blob.
  async function play(c: CallRow) {
    if (audio[c.id]) return;
    setBusy(c.id);
    try {
      const r = await fetch(`/api/crm/calls/audio?id=${c.id}`, { headers: auth(authToken) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); showToast?.(j.error || 'Recording unavailable'); return; }
      const blob = await r.blob();
      setAudio(a => ({ ...a, [c.id]: URL.createObjectURL(blob) }));
    } catch { showToast?.('Could not load the recording'); }
    finally { setBusy(null); }
  }

  // Calls too old to remember get closed as "not documented" (kept, never deleted).
  async function skipOld() {
    const n = list.filter(c => Date.now() - new Date(c.started_at).getTime() > 14 * 86_400_000).length;
    if (!window.confirm(`Mark every answered call older than 14 days that has no note as done?\n\nThey stay in the log, tagged "not documented". Nothing is deleted.${n ? ` (${n} in view now; older ones outside this view are included too.)` : ''}`)) return;
    setBusy('skipold');
    try {
      const r = await fetch(`/api/crm/calls?bulk=skip_old&days=14&business_unit=${businessUnit}`, { method: 'PATCH', headers: auth(authToken) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not clear them'); return; }
      showToast?.(`${j.skipped} old call${j.skipped === 1 ? '' : 's'} cleared ✓`);
      load();
    } finally { setBusy(null); }
  }

  async function remove(c: CallRow) {
    if (!window.confirm('Permanently delete this call record? This cannot be undone.')) return;
    setBusy(c.id);
    try {
      const r = await fetch(`/api/crm/calls?id=${c.id}`, { method: 'DELETE', headers: auth(authToken) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); showToast?.(j.error || 'Could not delete'); return; }
      setCalls(cs => cs.filter(x => x.id !== c.id));
    } finally { setBusy(null); }
  }

  async function syncNow() {
    setBusy('sync');
    try {
      const r = await fetch('/api/crm/calls/sync?days=14', { method: 'POST', headers: auth(authToken) });
      const j = await r.json().catch(() => ({}));
      showToast?.(r.ok ? `Synced with Talkroute — ${j.inserted ?? 0} new, ${j.updated ?? 0} updated${j.callHistoryBlocked ? ' · call history is not included in your Talkroute plan (voicemails + webhooks only)' : ''}` : (j.error || 'Sync failed'));
    } finally { setBusy(null); load(); loadThreads(); }
  }

  async function openTextThread(t: Thread) {
    if (openThread === t.conversation_id) { setOpenThread(null); return; }
    setOpenThread(t.conversation_id);
    try {
      const j = await fetch(`/api/crm/texts?conversation=${encodeURIComponent(t.conversation_id)}&business_unit=${businessUnit}`, { headers: auth(authToken) }).then(r => r.json());
      setThread(th => ({ ...th, [t.conversation_id]: j.messages ?? [] }));
    } catch { /* the preview still shows */ }
  }

  async function sendReply(t: Thread) {
    const body = (reply[t.conversation_id] || '').trim();
    if (!body) return;
    setBusy(t.conversation_id);
    try {
      const r = await fetch('/api/crm/texts', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify({ conversation_id: t.conversation_id, body }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not send'); return; }
      setReply(rp => ({ ...rp, [t.conversation_id]: '' }));
      setThread(th => ({ ...th, [t.conversation_id]: [...(th[t.conversation_id] ?? []), j.message] }));
      showToast?.('Text sent ✓');
      loadThreads();
    } finally { setBusy(null); }
  }

  async function handleThread(t: Thread, handled: boolean) {
    setBusy(t.conversation_id);
    try {
      const r = await fetch(`/api/crm/texts?conversation=${encodeURIComponent(t.conversation_id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify({ handled }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); showToast?.(j.error || 'Could not update'); return; }
      loadThreads();
    } finally { setBusy(null); }
  }

  async function saveSettings() {
    setBusy('settings');
    try {
      const body = { ...draft, notify_emails: draft.notify_emails_text ?? '', talkroute_numbers: draft.talkroute_numbers_text ?? '' };
      const r = await fetch(`/api/crm/calls/settings?business_unit=${businessUnit}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not save'); return; }
      setSettings(j.settings); showToast?.('Voice bot settings saved ✓');
    } finally { setBusy(null); }
  }

  async function settingsAction(action: 'test_talkroute' | 'register_webhooks' | 'add_forwarding_number') {
    setBusy(action);
    try {
      const r = await fetch('/api/crm/calls/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify({ action }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Talkroute request failed'); return; }
      if (action === 'test_talkroute') showToast?.(`Talkroute connected ✓${j.account?.name ? ` — ${j.account.name}` : ''}`);
      else if (action === 'add_forwarding_number') showToast?.(j.created ? `Bot line added to Talkroute forwarding numbers ✓ (transfer code ${j.number?.transferCode ?? '—'})` : 'Bot line is already a Talkroute forwarding number ✓');
      else showToast?.(`Webhooks ready ✓ ${j.created?.length ? `(added ${j.created.join(', ')})` : '(already registered)'}`);
    } finally { setBusy(null); }
  }

  async function logManual() {
    if (!manual.number.trim() && !manual.caller_name.trim()) { showToast?.('Enter a number or a name'); return; }
    setBusy('manual');
    try {
      const r = await fetch('/api/crm/calls', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify({ ...manual, business_unit: businessUnit }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not log the call'); return; }
      setManual({ number: '', caller_name: '', direction: 'inbound', summary: '', needs_follow_up: false }); setShowLog(false);
      showToast?.('Call logged ✓'); load();
    } finally { setBusy(null); }
  }

  // "Not in contacts": one row per number (the latest call), so a repeat caller is a single save.
  const newCallers = useMemo(() => {
    const seen = new Set<string>();
    return calls.filter(isNewCaller).filter(c => { const k = last10Digits(callNumberOf(c)); if (seen.has(k)) return false; seen.add(k); return true; });
  }, [calls]);
  const list = useMemo(() => filter === 'newcaller' ? newCallers : calls, [calls, filter, newCallers]);
  const agentName = useCallback((id: string | null) => {
    if (!id) return null;
    const a = agents.find(x => x.id === id);
    return a ? `${a.first_name ?? ''} ${a.last_name ?? ''}`.trim() || 'Agent' : null;
  }, [agents]);
  // Block / unblock the number on a call row. A saved contact can't be blocked from here (the API says so).
  const toggleBlock = async (c: CallRow) => {
    setBusy(c.id);
    try {
      const r = c.blocked
        ? await fetch(`/api/crm/call-blocklist?id=${c.blocked.id}`, { method: 'DELETE', headers: auth(authToken) })
        : await fetch('/api/crm/call-blocklist', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(authToken) }, body: JSON.stringify({ call_id: c.id, reason: c.intent ? `Blocked from a call: ${c.intent}` : 'Blocked from the Calling Log' }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { showToast?.(j.error || 'Could not update the block list'); return; }
      showToast?.(c.blocked ? 'Unblocked' : 'Blocked — future calls from this number get a goodbye');
      await load();
    } finally { setBusy(null); }
  };

  const mob = typeof window !== 'undefined' && window.innerWidth < 768;
  // Phone: the small buttons become round pills with a bigger tap target (same card standard as the rest of the phone CRM).
  const miniR: React.CSSProperties = mob ? { ...mini, borderRadius: 22, minHeight: 44, padding: '0 16px' } : mini;
  const light = (ok: boolean) => <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 9, background: ok ? '#22c55e' : '#ef4444', marginRight: 6, verticalAlign: 'middle' }} />;

  return (
    <div style={{ maxWidth: 960, margin: '0 auto', fontFamily: "'DM Sans',sans-serif" }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 4, flexWrap: 'wrap', rowGap: 8 }}>
        {!mob && <h2 style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 26, fontWeight: 700, margin: 0, color: 'var(--k-111)', whiteSpace: 'nowrap' }}>📞 Calling Log</h2>}
        <span style={{ fontSize: 13, color: 'var(--k-9ca3af)' }}>{loading ? '' : `${list.length} ${filter === 'follow_up' ? 'waiting on a call back' : filter === 'all' ? `calls · last ${days} days` : 'calls'}`}</span>
        <div style={mob ? { display: 'flex', gap: 8, width: '100%', overflowX: 'auto', flexWrap: 'nowrap', paddingBottom: 2, scrollbarWidth: 'none' as const } : { display: 'flex', gap: 8, flexWrap: 'wrap', marginLeft: 'auto' }}>
        {isAdmin && conn?.talkroute && <button onClick={syncNow} disabled={busy === 'sync'} style={{ ...miniR, flexShrink: 0, whiteSpace: 'nowrap', color: 'var(--k-9ca3af)' }}>{busy === 'sync' ? '⏳ Syncing…' : '⟳ Sync Talkroute'}</button>}
        <button onClick={() => setShowLog(v => !v)} style={{ ...miniR, flexShrink: 0, whiteSpace: 'nowrap' }}>＋ Log a call</button>
        {isAdmin && <button onClick={() => setShowBlocked(v => !v)} style={{ ...miniR, flexShrink: 0, whiteSpace: 'nowrap', background: showBlocked ? '#111' : 'var(--k-fff)', color: showBlocked ? '#fff' : 'var(--k-374151)' }}>🚫 Blocked numbers</button>}
        {isAdmin && <button onClick={() => setShowSetup(v => !v)} style={{ ...miniR, flexShrink: 0, whiteSpace: 'nowrap', background: showSetup ? '#111' : 'var(--k-fff)', color: showSetup ? '#fff' : 'var(--k-374151)' }}>⚙ Setup &amp; voice bot</button>}
        </div>
      </div>
      {!mob && <p style={{ fontSize: 13, color: 'var(--k-6b7280)', marginTop: 0, marginBottom: 14 }}>
        Calls and voicemails from Talkroute, plus every call the AI receptionist answers on the bot line — with what the caller wanted and who still needs a call back.
      </p>}

      {stats && (
        <div style={mob ? { display: 'flex', gap: 8, overflowX: 'auto', margin: '0 -2px 14px', padding: '2px 2px 6px', scrollbarWidth: 'none' as const } : { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(104px, 1fr))', gap: 10, marginBottom: 18 }}>
          {[
            { label: 'Needs call back', value: stats.follow_up, sub: stats.overdue ? `${stats.overdue} overdue now` : 'open follow-ups', tone: stats.follow_up ? 'var(--k-b91c1c)' : 'var(--k-15803d)', pick: 'follow_up' as const },
            { label: 'Needs a note', value: stats.wrapup ?? 0, sub: 'answered calls, 30 days', tone: stats.wrapup ? 'var(--k-a06a12)' : 'var(--k-15803d)', pick: 'wrapup' as const },
            { label: 'Today', value: stats.today, sub: 'calls', pick: 'all' as const },
            { label: 'This week', value: stats.week, sub: 'calls', pick: 'all' as const },
            { label: 'Bot answered', value: stats.bot, sub: 'last 7 days', tone: 'var(--k-6d28d9)', pick: 'bot' as const },
            { label: 'Missed', value: stats.missed, sub: 'last 7 days', tone: stats.missed ? 'var(--k-92400e)' : undefined, pick: 'missed' as const },
            { label: 'Voicemails', value: stats.voicemail, sub: 'last 7 days', pick: 'voicemail' as const },
            { label: 'Texts to answer', value: threads.filter(t => t.unanswered).length, sub: `${threads.length} thread${threads.length === 1 ? '' : 's'}`, tone: threads.some(t => t.unanswered) ? 'var(--k-b91c1c)' : undefined, pick: 'texts' as const },
          ].map(c => (
            <button key={c.label} onClick={() => { setFilter(c.pick); if (c.pick === 'texts') setTextsNeedReply(c.label === 'Texts to answer' && threads.some(t => t.unanswered)); }} style={{ minWidth: 0, ...(mob ? { flex: '0 0 124px' } : {}), background: 'var(--k-fff)', border: `1px solid ${filter === c.pick && c.pick !== 'all' ? '#c9922c' : 'var(--k-eef0f3)'}`, ...(mob ? { borderLeft: '1px solid var(--k-eef0f3)', borderRadius: 20, padding: '13px 14px', backgroundImage: `radial-gradient(circle at 100% 0%, color-mix(in srgb, ${c.tone || '#c9922c'} 22%, transparent), transparent 62%)`, boxShadow: '0 1px 2px rgba(0,0,0,.05), 0 8px 18px rgba(0,0,0,.05)' } : { borderLeft: `4px solid ${c.tone || 'var(--k-d1d5db)'}`, borderRadius: 14, padding: '11px 13px 10px 14px', boxShadow: '0 1px 3px rgba(0,0,0,.05)' }), textAlign: 'left', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
              <div style={{ fontSize: mob ? 12.5 : 10.5, textTransform: mob ? 'none' : 'uppercase', letterSpacing: mob ? 0 : '.06em', color: mob ? 'var(--k-6b7280)' : 'var(--k-9ca3af)', fontWeight: mob ? 600 : 700 }}>{c.label}</div>
              <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 28, fontWeight: 700, lineHeight: 1.1, marginTop: 3, color: c.tone || 'var(--k-111827)' }}>{c.value}</div>
              <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 1 }}>{c.sub}</div>
            </button>
          ))}
        </div>
      )}

      {queueOpen && (
        <WrapUpQueue
          listings={listings}
          calls={list.filter(needsWrap)}
          authToken={authToken}
          businessUnit={businessUnit}
          isMobile={typeof window !== 'undefined' && window.innerWidth < 768}
          showToast={showToast}
          profiles={agents}
          onMention={onMention}
          onSaved={(id, p) => setCalls(cs => cs.map(x => x.id === id ? { ...x, ...p, has_recording: x.has_recording } : x))}
          onClose={() => { setQueueOpen(false); load(); }}
        />
      )}

      {isAdmin && showBlocked && <BlockedNumbersPanel authToken={authToken} businessUnit={businessUnit} isAdmin={isAdmin} showToast={showToast} onChanged={load} />}

      {/* ── Setup & voice bot (admins) ── */}
      {isAdmin && showSetup && (
        <div style={{ background: 'var(--k-fff)', border: '1px solid #eef0f2', borderRadius: 12, padding: 16, marginBottom: 22 }}>
          <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: .6, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 10 }}>Connections</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 8, fontSize: 13, marginBottom: 12 }}>
            <div>{light(!!conn?.talkroute)} Talkroute API key {conn?.talkroute ? '' : <span style={{ color: 'var(--k-9ca3af)' }}>— add TALKROUTE_API_KEY in Vercel</span>}</div>
            <div>{light(!!conn?.talkroute_webhook_secret)} Talkroute webhook secret {conn?.talkroute_webhook_secret ? '' : <span style={{ color: 'var(--k-9ca3af)' }}>— add TALKROUTE_WEBHOOK_SECRET</span>}</div>
            <div>{light(!!conn?.twilio)} Twilio (bot line) {conn?.twilio ? '' : <span style={{ color: 'var(--k-9ca3af)' }}>— add TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN</span>}</div>
            <div>{light(!!conn?.anthropic)} Claude (the bot&apos;s brain)</div>
            <div title={knowledge?.titles?.join('\n')}>{light(!!knowledge?.configured && (knowledge?.count ?? 0) > 0)} Website listings {knowledge?.configured ? <span style={{ color: 'var(--k-6b7280)' }}>— the bot knows {knowledge.count} of our own listing{knowledge.count === 1 ? '' : 's'}{businessUnit === 'residential' ? ' and can look up any home on the MLS by address, MLS number, area, beds or budget' : ' from crecotx.com'}, refreshed every 5 min</span> : <span style={{ color: 'var(--k-9ca3af)' }}>— not connected for this workspace</span>}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <button onClick={() => settingsAction('test_talkroute')} disabled={!conn?.talkroute || busy === 'test_talkroute'} style={{ ...miniR, opacity: conn?.talkroute ? 1 : .5 }}>Test Talkroute connection</button>
            <button onClick={() => settingsAction('add_forwarding_number')} disabled={!conn?.talkroute || !settings?.twilio_number || busy === 'add_forwarding_number'} style={{ ...miniR, opacity: conn?.talkroute && settings?.twilio_number ? 1 : .5 }} title="Adds the bot line to Talkroute's Forwarding Numbers so you can route calls to it">Add bot line to Talkroute</button>
            <button onClick={() => settingsAction('register_webhooks')} disabled={!conn?.talkroute || !conn?.talkroute_webhook_secret || busy === 'register_webhooks'} style={{ ...miniR, opacity: conn?.talkroute && conn?.talkroute_webhook_secret ? 1 : .5 }} title="Tells Talkroute to push new calls and voicemails here the moment they happen">Register Talkroute webhooks</button>
          </div>

          <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: .6, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>How the bot answers</div>
          <ol style={{ fontSize: 13, color: 'var(--k-374151)', margin: '0 0 14px', paddingLeft: 20, lineHeight: 1.6 }}>
            <li>Buy a local voice number in Twilio and paste it below as the bot line.</li>
            <li>In the Twilio console, on that number: <em>A call comes in</em> → Webhook <code style={{ fontSize: 12, background: 'var(--k-f3f4f6)', padding: '1px 5px', borderRadius: 4 }}>{conn?.twilio_voice_url}</code> (POST), and <em>Call status changes</em> → <code style={{ fontSize: 12, background: 'var(--k-f3f4f6)', padding: '1px 5px', borderRadius: 4 }}>{conn?.twilio_status_url}</code>.</li>
            <li>In Talkroute, add the bot line as a <em>Forwarding Number</em>. Then send calls to it wherever you want the bot to pick up: as the after-hours destination (Settings → Hours), as the “if no one answers” fallback on your ring group, or as a menu option (“press 2 to leave details with our assistant”).</li>
            <li>Talkroute webhook URL (already used by the button above): <code style={{ fontSize: 12, background: 'var(--k-f3f4f6)', padding: '1px 5px', borderRadius: 4, wordBreak: 'break-all' }}>{conn?.talkroute_webhook_url}</code></li>
          </ol>

          <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: .6, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 8 }}>Voice bot settings · {businessUnit}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <div>
              <span style={label}>Bot</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer', padding: '8px 0' }}>
                <input type="checkbox" checked={draft.enabled !== false} onChange={e => setDraft(d => ({ ...d, enabled: e.target.checked }))} /> {draft.enabled !== false ? 'Answering calls' : 'Off — callers get a plain voicemail prompt'}
              </label>
            </div>
            <div><span style={label}>Bot name</span><input style={input} value={draft.bot_name ?? ''} onChange={e => setDraft(d => ({ ...d, bot_name: e.target.value }))} placeholder="Ava" /></div>
            <div><span style={label}>Company name (as spoken)</span><input style={input} value={draft.company_name ?? ''} onChange={e => setDraft(d => ({ ...d, company_name: e.target.value }))} placeholder={businessUnit === 'residential' ? 'Fair Oaks Realty Group' : 'CRECO'} /></div>
            <div><span style={label}>Bot line (Twilio number)</span><input style={input} value={draft.twilio_number ?? ''} onChange={e => setDraft(d => ({ ...d, twilio_number: e.target.value }))} placeholder="+1 210 555 0100" /></div>
            <div><span style={label}>Ring a person (Zack&apos;s cell) — optional</span><input style={input} value={draft.transfer_number ?? ''} onChange={e => setDraft(d => ({ ...d, transfer_number: e.target.value }))} placeholder="Callers who ask for Zack ring this; if no answer they leave voicemail on it" /></div>
            <div>
              <span style={label}>Route missed calls &amp; voicemails to</span>
              <select style={input} value={draft.missed_call_assignee ?? ''} onChange={e => setDraft(d => ({ ...d, missed_call_assignee: e.target.value || null }))}>
                <option value="">Automatic (the contact&apos;s agent / the property owner)</option>
                {agents.map(a => <option key={a.id} value={a.id}>{`${a.first_name ?? ''} ${a.last_name ?? ''}`.trim() || 'Agent'}</option>)}
              </select>
            </div>
            <div><span style={label}>Email the summary to</span><input style={input} value={draft.notify_emails_text ?? ''} onChange={e => setDraft(d => ({ ...d, notify_emails_text: e.target.value }))} placeholder="zack@crecotx.com, agent@…" /></div>
            <div><span style={label}>Your Talkroute numbers for this workspace</span><input style={input} value={draft.talkroute_numbers_text ?? ''} onChange={e => setDraft(d => ({ ...d, talkroute_numbers_text: e.target.value }))} placeholder="+1 210 555 0123, …" /></div>
          </div>
          <div style={{ marginTop: 12 }}><span style={label}>Greeting (leave blank for the default)</span><textarea style={{ ...input, minHeight: 56 }} value={draft.greeting ?? ''} onChange={e => setDraft(d => ({ ...d, greeting: e.target.value }))} placeholder={`Thanks for calling ${draft.company_name || 'CRECO'}, this is ${draft.bot_name || 'Ava'}. Our agents are with other clients right now, but I can take the details and have someone call you back. May I have your name?`} /></div>
          <div style={{ marginTop: 12 }}><span style={label}>Instructions for the bot</span><textarea style={{ ...input, minHeight: 90 }} value={draft.instructions ?? ''} onChange={e => setDraft(d => ({ ...d, instructions: e.target.value }))} placeholder={"Office hours are Mon–Fri 9–5 Central. For 8000 Fair Oaks Parkway tenant issues, ask for the suite number. Never quote lease rates."} /></div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
            <button onClick={saveSettings} disabled={busy === 'settings'} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }}>{busy === 'settings' ? 'Saving…' : 'Save settings'}</button>
            {settings && <span style={{ fontSize: 12, color: 'var(--k-9ca3af)' }}>Bot is {settings.enabled ? 'on' : 'off'}{settings.twilio_number ? ` · line ${pretty(settings.twilio_number)}` : ' · no bot line set yet'}</span>}
          </div>
        </div>
      )}

      {/* ── Log a call by hand ── */}
      {showLog && (
        <div style={{ background: 'var(--k-fff)', border: '1px solid #eef0f2', borderRadius: 12, padding: 14, marginBottom: 18, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, alignItems: 'end' }}>
          <div><span style={label}>Number</span><input style={input} value={manual.number} onChange={e => setManual(m => ({ ...m, number: e.target.value }))} placeholder="(210) 555-0123" /></div>
          <div><span style={label}>Name</span><input style={input} value={manual.caller_name} onChange={e => setManual(m => ({ ...m, caller_name: e.target.value }))} /></div>
          <div><span style={label}>Direction</span><select style={input} value={manual.direction} onChange={e => setManual(m => ({ ...m, direction: e.target.value }))}><option value="inbound">They called us</option><option value="outbound">We called them</option></select></div>
          <div style={{ gridColumn: '1 / -1' }}><span style={label}>What was it about</span><input style={input} value={manual.summary} onChange={e => setManual(m => ({ ...m, summary: e.target.value }))} /></div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}><input type="checkbox" checked={manual.needs_follow_up} onChange={e => setManual(m => ({ ...m, needs_follow_up: e.target.checked }))} /> Needs a call back</label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => setShowLog(false)} style={miniR}>Cancel</button>
            <button onClick={logManual} disabled={busy === 'manual'} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }}>Save call</button>
          </div>
        </div>
      )}

      {/* ── Filters ── */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <div style={mob ? { display: 'flex', gap: 8, width: '100%', overflowX: 'auto', flexWrap: 'nowrap', paddingBottom: 2, scrollbarWidth: 'none' as const } : { display: 'contents' }}>
        {([['all', 'All'], ['follow_up', '🔔 Needs call back'], ['wrapup', '📝 Needs a note'], ['bot', '🤖 Bot'], ['voicemail', '📼 Voicemail'], ['missed', 'Missed'], ['newcaller', `➕ Not in contacts${(filter === 'all' || filter === 'newcaller') && newCallers.length ? ` (${newCallers.length})` : ''}`], ['texts', '💬 Texts']] as const).map(([k, t]) => (
          <button key={k} onClick={() => setFilter(k)} style={{ ...miniR, flexShrink: 0, whiteSpace: 'nowrap', minHeight: mob ? 40 : 32, padding: mob ? '6px 16px' : '6px 11px', background: filter === k ? '#111' : 'var(--k-fff)', color: filter === k ? '#fff' : 'var(--k-374151)', borderColor: filter === k ? '#111' : 'var(--k-e5e7eb)' }}>{t}</button>
        ))}
        </div>
        <input value={qLive} onChange={e => setQLive(e.target.value)} placeholder="Search name, number, what they wanted…" style={{ ...input, flex: '1 1 200px', width: 'auto', minHeight: mob ? 44 : 32, padding: mob ? '6px 16px' : '6px 10px', ...(mob ? { borderRadius: 22 } : {}) }} />
        {(internalHidden > 0 || showInternal) && <button onClick={() => setShowInternal(v => !v)} title="Calls between our own lines, the team's phones and the phones Talkroute forwards to" style={{ ...miniR, minHeight: mob ? 40 : 32, padding: mob ? '6px 16px' : '6px 11px', background: showInternal ? '#111' : 'var(--k-fff)', color: showInternal ? '#fff' : 'var(--k-6b7280)', borderColor: showInternal ? '#111' : 'var(--k-e5e7eb)' }}>👥 {showInternal ? 'Hiding none' : `Internal hidden (${internalHidden})`}</button>}
        <select value={days} onChange={e => setDays(Number(e.target.value))} style={{ ...input, width: 'auto', minHeight: mob ? 44 : 32, padding: mob ? '6px 14px' : '6px 8px', fontSize: 12.5, ...(mob ? { borderRadius: 22 } : {}) }}>
          {[7, 30, 90, 365].map(d => <option key={d} value={d}>Last {d} days</option>)}
        </select>
      </div>

      {filter === 'texts' ? (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--k-6b7280)', cursor: 'pointer' }}>
              <input type="checkbox" checked={textsNeedReply} onChange={e => setTextsNeedReply(e.target.checked)} /> Only threads waiting on a reply
            </label>
            <span style={{ fontSize: 12, color: 'var(--k-9ca3af)' }}>· replies go out from your Talkroute number</span>
          </div>
          {threads.filter(t => !textsNeedReply || t.unanswered).length === 0 ? (
            <div style={{ textAlign: 'center', padding: '48px 0', color: 'var(--k-9ca3af)' }}>
              <div style={{ fontSize: 40, marginBottom: 8 }}>💬</div>
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--k-374151)' }}>{textsNeedReply ? 'Every text has been answered.' : 'No text threads in this window.'}</div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {threads.filter(t => !textsNeedReply || t.unanswered).map(t => {
                const openNow = openThread === t.conversation_id;
                const who = t.contact?.name || pretty(t.number);
                const msgs = thread[t.conversation_id];
                return (
                  <div key={t.conversation_id} style={{ background: 'var(--k-fff)', border: `1px solid ${t.unanswered ? 'var(--k-f3e4c4)' : '#eef0f2'}`, borderLeft: `4px solid ${t.unanswered ? '#c9922c' : 'var(--k-e5e7eb)'}`, borderRadius: 12, padding: '12px 14px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', rowGap: 6 }}>
                      <span style={{ fontSize: 20, flexShrink: 0 }}>💬</span>
                      <div style={{ flex: '1 1 220px', minWidth: 0, cursor: 'pointer' }} onClick={() => openTextThread(t)}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--k-111)' }}>{who}</span>
                          {t.contact && onOpenContact && <button onClick={e => { e.stopPropagation(); onOpenContact(t.contact!.id); }} style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-1d4ed8)', background: 'var(--k-dbeafe)', border: 'none', borderRadius: 6, padding: '2px 7px', cursor: 'pointer' }}>👤 Contact{t.contact.type ? ` · ${t.contact.type}` : ''}</button>}
                          {t.unanswered && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-92400e)', background: 'var(--k-fef3c7)', borderRadius: 6, padding: '2px 7px' }}>Needs reply</span>}
                          <span style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>{t.count} message{t.count === 1 ? '' : 's'}</span>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginTop: 2 }}>{when(t.last.sent_at)}{t.contact ? ` · ${pretty(t.number)}` : ''}{t.our_number ? ` · to ${pretty(t.our_number)}` : ''}</div>
                        {!openNow && <div style={{ fontSize: 13, color: 'var(--k-374151)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.last.direction === 'outbound' ? '↩ You: ' : ''}{t.last.body || (t.last.attachments?.length ? '📎 Attachment' : '')}</div>}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flexShrink: 0 }}>
                        {t.number && <a href={`tel:${t.number}`} style={{ ...miniR, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }} title="Call them">📞</a>}
                        <button onClick={() => openTextThread(t)} style={miniR}>{openNow ? '▾ Close' : '▸ Open thread'}</button>
                        {t.unanswered
                          ? <button onClick={() => handleThread(t, true)} disabled={busy === t.conversation_id} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }} title="No reply needed">✓ Handled</button>
                          : <button onClick={() => handleThread(t, false)} disabled={busy === t.conversation_id} style={{ ...miniR, color: 'var(--k-9ca3af)' }} title="Flag for a reply">🔔</button>}
                      </div>
                    </div>
                    {openNow && (
                      <div style={{ marginTop: 10, borderTop: '1px solid #f1f2f4', paddingTop: 10 }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13, maxHeight: 360, overflowY: 'auto', paddingRight: 4 }}>
                          {!msgs && <Skeleton rows={4} />}
                          {(msgs ?? []).map(m => (
                            <div key={m.id} style={{ display: 'flex', justifyContent: m.direction === 'outbound' ? 'flex-end' : 'flex-start' }}>
                              <div style={{ maxWidth: '78%', background: m.direction === 'outbound' ? 'var(--k-fdf6e9)' : 'var(--k-f3f4f6)', color: 'var(--k-111)', borderRadius: 10, padding: '6px 10px' }}>
                                {m.body && <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>}
                                {(m.attachments ?? []).map(a => a.link ? <a key={a.id} href={a.link} target="_blank" rel="noopener noreferrer" style={{ display: 'block', fontSize: 12, color: 'var(--k-1d4ed8)' }}>📎 {a.fileType || (a as { file_type?: string }).file_type || 'attachment'}</a> : null)}
                                <div style={{ fontSize: 10.5, color: 'var(--k-9ca3af)', marginTop: 2 }}>{when(m.sent_at)}{m.direction === 'outbound' && m.sent_by ? ` · ${m.sent_by}` : ''}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                        <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'flex-end' }}>
                          <textarea value={reply[t.conversation_id] ?? ''} onChange={e => setReply(rp => ({ ...rp, [t.conversation_id]: e.target.value }))} placeholder={`Reply to ${who}…`} style={{ ...input, minHeight: 44, flex: 1 }}
                            onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') sendReply(t); }} />
                          <button onClick={() => sendReply(t)} disabled={busy === t.conversation_id || !(reply[t.conversation_id] || '').trim()} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }}>{busy === t.conversation_id ? 'Sending…' : 'Send'}</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : nothingConnected && !loading && list.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '40px 16px', color: 'var(--k-9ca3af)', background: 'var(--k-fffdf6)', border: '2px dashed var(--k-e6d3a2)', borderRadius: 12 }}>
          <div style={{ fontSize: 40, marginBottom: 8 }}>📞</div>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--k-374151)' }}>Nothing is plugged in yet.</div>
          <div style={{ fontSize: 13, maxWidth: 520, margin: '6px auto 0' }}>
            Add the Talkroute API key to pull your call history and voicemails here, and a Twilio number for the AI receptionist. {isAdmin ? 'Open “Setup & voice bot” above for the exact steps.' : 'Ask an admin to finish the setup.'}
          </div>
        </div>
      ) : loading ? <Skeleton rows={4} />
        : list.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '48px 0', color: 'var(--k-9ca3af)' }}>
            <div style={{ fontSize: 40, marginBottom: 8 }}>✅</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--k-374151)' }}>{filter === 'follow_up' ? 'Nobody is waiting on a call back.' : filter === 'wrapup' ? 'Every answered call has a note.' : filter === 'newcaller' ? 'Every caller you spoke with is already a contact.' : 'No calls match.'}</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filter === 'wrapup' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', background: 'var(--k-fffdf6)', border: '1px solid var(--k-e6d3a2)', borderRadius: 12, padding: '12px 14px' }}>
                <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--k-111)' }}>{list.length} answered call{list.length === 1 ? '' : 's'} with no note</div>
                  <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginTop: 2 }}>Step through them one at a time — one tap each — or clear the old ones nobody can remember.</div>
                </div>
                <button onClick={() => setQueueOpen(true)} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none', minHeight: 44, flex: '1 1 150px' }}>▶ Start wrap-up queue</button>
                {isAdmin && <button onClick={skipOld} disabled={busy === 'skipold'} style={{ ...miniR, minHeight: 44, flex: '1 1 150px' }} title="Marks calls older than 14 days as done without a note. Nothing is deleted.">{busy === 'skipold' ? 'Working…' : 'Clear ones older than 14 days'}</button>}
              </div>
            )}
            {list.map(c => {
              const badge = resultBadge(c);
              const openNow = open === c.id;
              const who = c.contact?.name || c.caller_name || pretty(c.from_number || c.to_number);
              const num = c.direction === 'outbound' ? c.to_number : c.from_number;
              const pending = c.needs_follow_up && !c.handled_at;
              const urgent = (c.ai_meta?.urgency as string) === 'high';
              const di = pending ? dueInfo(c) : null;
              const hot = urgent || (di?.overdue ?? false);   // urgent OR past-due → the row goes red
              return (
                <div key={c.id} id={`call-${c.id}`} style={{ background: 'var(--k-fff)', border: `1px solid ${pending ? (hot ? 'var(--k-fca5a5)' : '#f3e4c4') : '#eef0f2'}`, borderLeft: `4px solid ${pending ? (hot ? '#ef4444' : '#c9922c') : 'var(--k-e5e7eb)'}`, borderRadius: mob ? 20 : 14, padding: mob ? '15px 14px' : '13px 15px', boxShadow: mob ? '0 1px 2px rgba(0,0,0,.05), 0 8px 18px rgba(0,0,0,.06)' : '0 1px 3px rgba(0,0,0,.05)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', rowGap: 6 }}>
                    <span style={{ fontSize: 20, flexShrink: 0 }} title={c.source}>{kindIcon(c)}</span>
                    <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--k-111)' }}>{who}</span>
                        {c.contact && onOpenContact && <button onClick={() => onOpenContact(c.contact!.id)} style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-1d4ed8)', background: 'var(--k-dbeafe)', border: 'none', borderRadius: 6, padding: '2px 7px', cursor: 'pointer' }}>👤 Contact{c.contact.type ? ` · ${c.contact.type}` : ''}</button>}
                        <span style={{ fontSize: 11, fontWeight: 700, color: badge.fg, background: badge.bg, borderRadius: 6, padding: '2px 7px' }}>{badge.text}</span>
                        {c.blocked && c.result !== 'blocked' && <span title={c.blocked.reason ?? undefined} style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-991b1b)', background: 'var(--k-fee2e2)', borderRadius: 6, padding: '2px 7px' }}>🚫 Number blocked{c.blocked.source === 'auto' ? ' (auto)' : ''}</span>}
                        {urgent && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-b91c1c)', background: 'var(--k-fee2e2)', borderRadius: 6, padding: '2px 7px' }}>🚨 Urgent</span>}
                        {pending && di && <span title={c.follow_up_due ? formatCentral(c.follow_up_due) : undefined} style={{ fontSize: 11, fontWeight: 700, color: di.overdue ? 'var(--k-b91c1c)' : 'var(--k-a06a12)', background: di.overdue ? 'var(--k-fee2e2)' : 'var(--k-fef3c7)', borderRadius: 6, padding: '2px 7px' }}>⏰ {di.label}</span>}
                        {pending && !di && (() => { const aH = (Date.now() - new Date(c.started_at).getTime()) / 3_600_000; const col = aH >= 72 ? 'var(--k-b91c1c)' : aH >= 24 ? 'var(--k-a06a12)' : '#9ca3af'; return <span style={{ fontSize: 11, fontWeight: aH >= 24 ? 700 : 600, color: col }}>waiting {waiting(c)}</span>; })()}
                        {pending && c.assignee_name && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-3730a3)', background: 'var(--k-e0e7ff)', borderRadius: 6, padding: '2px 7px' }}>→ {c.assignee_name}</span>}
                        {c.handled_at && <span style={{ fontSize: 11, color: 'var(--k-15803d)', fontWeight: 700 }}>✓ Handled{c.handled_by_name ? ` by ${c.handled_by_name}` : ''}</span>}
                        {(() => { const o = outcomeMeta(c.outcome); return o ? <button onClick={() => setWrapFor(wrapFor === c.id ? null : c.id)} title={c.wrapped_by_name ? `Wrapped up by ${c.wrapped_by_name}` : 'Change'} style={{ fontSize: 11, fontWeight: 700, color: o.fg, background: o.bg, border: 'none', borderRadius: 6, padding: '2px 7px', cursor: 'pointer' }}>{o.label}</button> : null; })()}
                        {needsWrap(c) && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--k-a06a12)', background: 'var(--k-fef3c7)', borderRadius: 6, padding: '2px 7px' }}>📝 No note yet</span>}
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginTop: 2 }}>
                        {when(c.started_at)}{c.duration_sec ? ` · ${dur(c.duration_sec)}` : ''}{c.answered_by_name ? ` · ${c.answered_by_name.split(' ')[0]} answered` : ''}{num && (c.contact || c.caller_name) ? ` · ${pretty(num)}` : ''}{c.callback_number && c.callback_number !== num ? ` · call back ${pretty(c.callback_number)}` : ''}
                        {c.ai_meta?.property ? <span style={{ color: 'var(--k-374151)', fontWeight: 600 }}> · 🏢 {String(c.ai_meta.property)}</span> : ''}
                        {c.intent ? <span style={{ color: 'var(--k-a06a12)', fontWeight: 600 }}> · {c.intent}</span> : ''}
                      </div>
                      {c.history && (() => {
                        const h = c.history, n = h.prior + 1;
                        const ord = n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`;
                        // Calling and never getting a person is the most urgent kind of repeat caller.
                        const never = !h.reached;
                        return (
                          <div style={{ marginTop: 4, display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', fontSize: 12.5 }}>
                            <span style={{ fontWeight: 700, borderRadius: 6, padding: '2px 8px', whiteSpace: 'nowrap', background: never ? 'var(--k-fee2e2)' : 'var(--k-eef2ff)', color: never ? 'var(--k-b91c1c)' : 'var(--k-3730a3)' }}>🔁 {ord} call{never ? ' — never reached' : ''}</span>
                            <span style={{ color: 'var(--k-6b7280)' }}>last {when(h.last.at)} — {h.last.label}{h.last.by ? ` (${h.last.by})` : ''}{h.last.note ? <span style={{ color: 'var(--k-374151)' }}> · “{h.last.note}”</span> : ''}</span>
                          </div>
                        );
                      })()}
                      {(c.summary || c.transcript) && !openNow && <div style={{ fontSize: 13, color: 'var(--k-374151)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.summary || c.transcript}</div>}
                      {!c.summary && !c.transcript && c.notes && !openNow && wrapFor !== c.id && <div style={{ fontSize: 13, color: 'var(--k-374151)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>📝 {c.notes}</div>}
                    </div>
                    {/* maxWidth/shrink (not flexShrink:0): on a phone this group is wider than the screen if it can't wrap. */}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flex: '0 1 auto', maxWidth: '100%', minWidth: 0 }}>
                      {needsWrap(c) && wrapFor !== c.id && <button onClick={() => setWrapFor(c.id)} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }} title="Ten seconds: what it was, a note, and who it was">📝 Wrap up</button>}
                      {num && <a href={`tel:${num}`} data-call-id={c.id} data-contact-id={c.contact?.id ?? ''} data-name={c.contact?.name || c.caller_name || ''} data-pending={pending ? '1' : '0'} style={{ ...miniR, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }} title="Call back">📞</a>}
                      {num && <button onClick={() => setTextFor(textFor === c.id ? null : c.id)} style={{ ...miniR, background: textFor === c.id ? '#111' : undefined, color: textFor === c.id ? '#fff' : undefined }} title="Text them from the office line">💬 Text</button>}
                      {c.has_recording && <button onClick={() => play(c)} disabled={busy === c.id} style={miniR} title="Play recording">{audio[c.id] ? '🔊' : '▶'}</button>}
                      {(c.summary || c.transcript || c.source === 'voicebot' || c.notes) && <button onClick={() => toggleOpen(c)} style={miniR}>{openNow ? '▾ Less' : '▸ Details'}</button>}
                      {pending
                        ? <button onClick={() => patch(c, { handled: true }, 'Marked as handled ✓')} disabled={busy === c.id} style={{ ...miniR, background: '#c9922c', color: '#fff', border: 'none' }}>✓ Handled</button>
                        : c.handled_at ? <button onClick={() => patch(c, { handled: false, needs_follow_up: true })} disabled={busy === c.id} style={{ ...miniR, color: 'var(--k-9ca3af)' }} title="Put it back in the queue">↩</button>
                        : <span style={{ position: 'relative', display: 'inline-flex' }}>
                            <button onClick={() => setCbMenu(cbMenu === c.id ? null : c.id)} disabled={busy === c.id} style={{ ...miniR, color: 'var(--k-9ca3af)' }} title="Flag for a call back — pick when to be reminded" aria-haspopup="menu" aria-expanded={cbMenu === c.id}>🔔</button>
                            {cbMenu === c.id && <CallbackTimeMenu busy={busy === c.id} onPick={iso => flagWithTime(c, iso)} onClose={() => setCbMenu(null)} />}
                          </span>}
                      {isAdmin && c.direction !== 'outbound' && !c.contact && c.from_number && (c.blocked
                        ? <button onClick={() => toggleBlock(c)} disabled={busy === c.id} style={miniR} title="Let this number through again">Unblock</button>
                        : <button onClick={() => toggleBlock(c)} disabled={busy === c.id} style={{ ...miniR, color: 'var(--k-991b1b)' }} title="Hang up on this number if it calls the bot line again">🚫 Block</button>)}
                      {!c.contact && !needsWrap(c) && c.outcome !== 'spam' && (c.from_number || c.to_number || c.callback_number) && <button onClick={() => setWrapFor(wrapFor === c.id ? null : c.id)} disabled={busy === c.id} style={miniR} title="Save this caller as a contact, or link them to one">＋ Contact</button>}
                      {isSuperAdmin && <button onClick={() => remove(c)} disabled={busy === c.id} style={{ ...miniR, color: '#e5b4b4', borderColor: 'var(--k-f3e4e4)' }} title="Delete this record">✕</button>}
                    </div>
                  </div>
                  {textFor === c.id && num && (
                    <div style={{ marginTop: 9 }}>
                      <QuickText authToken={authToken} businessUnit={businessUnit} contactId={c.contact?.id ?? null} phone={num} name={c.contact?.name || c.caller_name || undefined}
                        templates={[{ label: 'Tried to reach you', body: "Hi, this is CRECO. We just tried to reach you. What's a good time to talk?" }, { label: 'Thanks for calling', body: 'Hi, this is CRECO. Thanks for calling. How can we help?' }]}
                        showToast={showToast} />
                    </div>
                  )}
                  {pending && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginTop: 9, paddingTop: 9, borderTop: '1px dashed var(--k-f0e6cf)' }}>
                      <span style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: .5, textTransform: 'uppercase', color: '#c9922c' }}>Call back</span>
                      <button onClick={() => setDue(c, preset('hour'))} disabled={busy === c.id} style={chip}>+1h</button>
                      <button onClick={() => setDue(c, preset('eod'))} disabled={busy === c.id} style={chip}>Today 5p</button>
                      <button onClick={() => setDue(c, preset('tmrw'))} disabled={busy === c.id} style={chip}>Tmrw 9a</button>
                      <input type="datetime-local" value={toLocalInput(c.follow_up_due)} onChange={e => setDue(c, fromLocalInput(e.target.value))} style={{ ...input, width: 'auto', minHeight: 30, padding: '4px 8px', fontSize: 12 }} title="Pick a due time" />
                      {c.follow_up_due && <button onClick={() => setDue(c, null)} disabled={busy === c.id} style={{ ...chip, color: 'var(--k-9ca3af)', background: 'var(--k-fff)', borderColor: 'var(--k-e5e7eb)' }}>clear</button>}
                      {agents.length > 0 && (
                        <select value={c.follow_up_assignee ?? ''} onChange={e => assign(c, e.target.value)} style={{ ...input, width: 'auto', minHeight: 30, padding: '4px 8px', fontSize: 12 }} title="Assign this call back to an agent">
                          <option value="">Unassigned</option>
                          {agents.map(a => <option key={a.id} value={a.id}>{`${a.first_name ?? ''} ${a.last_name ?? ''}`.trim() || 'Agent'}</option>)}
                        </select>
                      )}
                    </div>
                  )}
                  {wrapFor === c.id && (
                    <CallWrapUp
                      listings={listings}
                      call={c}
                      authToken={authToken}
                      businessUnit={businessUnit}
                      showToast={showToast}
                      profiles={agents}
                      onMention={onMention}
                      onClose={() => setWrapFor(null)}
                      onSaved={p => {
                        setCalls(cs => cs.map(x => x.id === c.id ? { ...x, ...(p as Partial<CallRow>), has_recording: x.has_recording } : x));
                        fetch(`/api/crm/calls?stats=1&business_unit=${businessUnit}`, { headers: auth(authToken) }).then(r => r.json()).then(sj => sj.stats && setStats(sj.stats)).catch(() => {});
                      }}
                    />
                  )}
                  {audio[c.id] && <audio controls autoPlay src={audio[c.id]} style={{ width: '100%', marginTop: 10, height: 36 }} />}
                  {openNow && (
                    <div style={{ marginTop: 10, borderTop: '1px solid #f1f2f4', paddingTop: 10 }}>
                      {c.summary && <div className="crm-allow-copy" style={{ fontSize: 13.5, color: 'var(--k-111)', background: 'var(--k-faf7ef)', borderLeft: '3px solid #c9922c', padding: '8px 10px', borderRadius: 4, marginBottom: 10 }}>{c.summary}</div>}
                      {c.source === 'voicebot' ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13 }}>
                          {(turns[c.id] ?? []).length === 0 && c.transcript && <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: 0, color: 'var(--k-374151)' }}>{c.transcript}</pre>}
                          {(turns[c.id] ?? []).map(t => (
                            <div key={t.id} style={{ display: 'flex', gap: 8, justifyContent: t.role === 'bot' ? 'flex-start' : 'flex-end' }}>
                              <div style={{ maxWidth: '78%', background: t.role === 'bot' ? 'var(--k-f3f4f6)' : 'var(--k-fdf6e9)', color: 'var(--k-111)', borderRadius: 10, padding: '6px 10px' }}>
                                <span style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--k-9ca3af)', textTransform: 'uppercase', letterSpacing: .4, display: 'block' }}>{t.role === 'bot' ? (settings?.bot_name || 'Bot') : 'Caller'}</span>{t.text}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : c.transcript ? <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: 0, fontSize: 13, color: 'var(--k-374151)' }}>{c.transcript}</pre> : null}
                      <div style={{ marginTop: 10 }}>
                        <span style={label}>Your notes</span>
                        <MentionTextarea value={noteDraft[c.id] ?? c.notes ?? ''} onChange={v => setNoteDraft(n => ({ ...n, [c.id]: v }))} profiles={agents} listings={listings} style={{ ...input, minHeight: 52 }} placeholder="What you did about it… (@ teammate · # property)" />
                        {(noteDraft[c.id] ?? c.notes ?? '') !== (c.notes ?? '') && <button onClick={async () => {
                          const next = noteDraft[c.id] ?? '';
                          await patch(c, { notes: next }, 'Note saved ✓');
                          if (onMention) {
                            const before = new Set(parseMentionIds(c.notes ?? '', agents));
                            const fresh = parseMentionIds(next, agents).filter(id => !before.has(id));
                            if (fresh.length) onMention(fresh, c, next);
                          }
                        }} disabled={busy === c.id} style={{ ...miniR, marginTop: 6 }}>Save note</button>}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
    </div>
  );
}
