'use client';

import CrmAttachPicker from './CrmAttachPicker';
import { AttachmentCards } from './AttachmentPreview';
import EmailToolbar from './EmailToolbar';
import { sendWarnings, type PreviewItem } from '@/lib/attachment-preview';
import type { CrmAttachItem } from '@/lib/crm-attachments';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { sanitizeHtml } from '@/lib/sanitize';
import { confirmDialog } from '@/lib/confirm-dialog';
import ProofreadBar from './ProofreadBar';
import { getDraft, writeLocalDraft, pushDraft, deleteDraft, dropLocalDraft, draftRev, draftUnsynced, draftSettled, fetchDraft, takeServerDraft, draftFilesKey, holdDraftOpen, announceDraft, onDraftEvent, type DraftContext, type DraftHold, type ServerDraft } from '@/lib/email-drafts';
import { sameDraftText, SENDING_FRESH_MS, type DraftText } from '@/lib/draft-guard';
import { holdText } from '@/lib/draft-hold';
import { chicagoLocalToUTC, chicagoToday } from '@/lib/chicago-time';
import { shrinkImage } from '@/lib/image-shrink';
import { repeatDialog, type DraftRefusal, type SendOpts, type SendResult } from '@/lib/repeat-dialog';
import type { RepeatInfo } from '@/lib/send-threading';
import { addPendingSend, elementReachable, sendingToLabel } from '@/lib/pending-sends';

// One composer for every "write an email" surface (deal Emails tab, contact card, inline thread
// reply, and the docked global Compose window). State and sending stay with the caller — this is
// the UI plus the Gmail-style niceties: contact autocomplete, Cc/Bcc, undo send, send checks,
// and a draft that survives closing the window.

export type Suggestion = { name: string; email: string };

const ADDR_VALID = /\S+@\S+\.\S+/;
const splitAddrs = (v: string) => v.split(/[,;]+/).map(s => s.trim()).filter(Boolean);
const chipLabel = (a: string) => {
  const m = a.match(/^(.*)<(.+)>$/);
  return m ? (m[1].trim().replace(/^"|"$/g, '') || m[2].trim()) : a;
};

type Tpl = { name: string; subject: string; body: string; id?: string; shared?: boolean; by?: string };
// Starters use {first_name} and {property}; the signature is added on send, so none end with a sign-off.
const STARTERS: Tpl[] = [
  { name: 'Quick follow-up', subject: 'Following up', body: 'Hi {first_name},<br><br>Just following up on my last note. Do you have a few minutes this week to talk through next steps?<br><br>Happy to work around your schedule.' },
  { name: 'Nice to connect', subject: 'Nice to connect', body: 'Hi {first_name},<br><br>Great to connect. I work with owners, tenants and investors on commercial property in the area, and I would be glad to help however makes sense for you.<br><br>What are you looking for right now?' },
  { name: 'Sending documents', subject: 'Documents for {property}', body: 'Hi {first_name},<br><br>Attached are the documents we discussed for {property}. Take a look and let me know if you have any questions.<br><br>I can walk through anything on a quick call.' },
  { name: 'Schedule a tour', subject: 'Tour of {property}', body: 'Hi {first_name},<br><br>Would you like to tour {property}? I can meet you there. Let me know a couple of days and times that work and I will confirm.' },
  { name: 'After a tour', subject: 'Thanks for touring {property}', body: 'Hi {first_name},<br><br>Thanks for taking the time to see {property}. What did you think? If it is a fit, I can put together next steps, and if not, tell me what to look for and I will keep searching.' },
  { name: 'Lease check-in', subject: 'Checking in on your lease', body: 'Hi {first_name},<br><br>I wanted to check in as your lease at {property} comes up. Have you thought about your plans? I can walk through renewal options or other space if you are weighing a change.' },
];
const TPL_KEY = 'crm_email_templates_v1';
const loadMine = (): Tpl[] => { try { const v = JSON.parse(localStorage.getItem(TPL_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const saveMine = (t: Tpl[]) => { try { localStorage.setItem(TPL_KEY, JSON.stringify(t)); } catch { /* private window — templates just won't persist */ } };
const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const LABEL: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: 'var(--k-6b7280)', width: 52, flexShrink: 0, paddingTop: 11 };
const ROW: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 6, padding: '2px 12px', borderBottom: '1px solid var(--k-f3f4f6)' };
const CHIP: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%', padding: '3px 4px 3px 9px', background: 'var(--k-f3f4f6)', border: '1px solid var(--k-e5e7eb)', borderRadius: 14, fontSize: 13, color: 'var(--k-374151)' };

const BIG_FILE_MAX = 15 * 1024 * 1024; // the most a single emailed file may be (uploaded straight to storage when it won't fit in the request)
const EMAIL_TOTAL_MAX = 18 * 1024 * 1024; // all files on one email: Gmail's 25 MB message limit minus the ~1/3 base64 adds
const UPLOAD_BUDGET = 3_200_000; // bytes of files per email sent from this window (request limit ~4.5 MB, base64 adds a third)

// Chips + a free-typing tail with contact suggestions. The parent only ever sees one comma-separated
// string of plain emails, and anything still being typed is included in it, so a pending address is
// never silently dropped.
function AddressField({ value, onChange, placeholder, autoFocus, suggest, nameFor, label, reorder, chipFor }: {
  value: string; onChange: (v: string) => void; placeholder: string; autoFocus?: boolean;
  suggest?: (q: string) => Suggestion[]; nameFor?: (email: string) => string | undefined; label: string;
  /** To line: every address after the first gets a "First" button that moves it to the front. */
  reorder?: boolean;
  /** How one address's chip reads, when its name alone would not say which address it is. */
  chipFor?: (email: string) => { text: string; main?: boolean } | undefined;
}) {
  const [chips, setChips] = useState<string[]>(() => splitAddrs(value));
  const [draft, setDraft] = useState('');
  const [sel, setSel] = useState(0);
  const [focused, setFocused] = useState(false);
  const emitted = useRef(value);
  const inputRef = useRef<HTMLInputElement>(null);

  // A reply-all, a restored draft, or a clear changes the string from outside — re-read it.
  useEffect(() => {
    if (value !== emitted.current) { setChips(splitAddrs(value)); setDraft(''); emitted.current = value; }
  }, [value]);

  const emit = (c: string[], d: string) => {
    const v = [...c, d.trim()].filter(Boolean).join(', ');
    emitted.current = v;
    onChange(v);
  };
  const addChip = (a: string) => {
    if (chips.some(c => c.toLowerCase() === a.toLowerCase())) { setDraft(''); emit(chips, ''); return; }
    const next = [...chips, a];
    setChips(next); setDraft(''); setSel(0); emit(next, '');
  };
  const commit = () => {
    const d = draft.trim();
    if (!d || !ADDR_VALID.test(d)) return;
    addChip(d);
  };
  const q = draft.trim();
  const sugg = focused && suggest && q.length >= 1 ? suggest(q).filter(s => !chips.some(c => c.toLowerCase() === s.email.toLowerCase())).slice(0, 6) : [];
  const bad = q.length > 0 && !ADDR_VALID.test(q) && sugg.length === 0;
  const narrow = typeof window !== 'undefined' && window.innerWidth < 768; // phones: the field is squeezed beside Cc/Bcc, so stack name over address

  return (
    <div onClick={e => { if (e.target === e.currentTarget) inputRef.current?.focus(); }}
      style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, padding: '6px 0' }}>
      {chips.map((a, i) => (
        <span key={a + i} style={chipFor?.(a)?.main ? { ...CHIP, background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)', color: 'var(--k-92400e)' } : CHIP} title={a}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chipFor?.(a)?.text ?? nameFor?.(a) ?? chipLabel(a)}</span>
          {reorder && i > 0 && ADDR_VALID.test(a) && (
            <button type="button" aria-label={`Put ${a} first`} title="Put this address first" onClick={() => { const next = [a, ...chips.filter((_, j) => j !== i)]; setChips(next); emit(next, draft); }}
              style={{ background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, cursor: 'pointer', color: '#a8741a', fontSize: 11, fontWeight: 700, lineHeight: 1, padding: narrow ? '6px 8px' : '3px 6px', minWidth: 0, minHeight: 0, flexShrink: 0, whiteSpace: 'nowrap', fontFamily: "'DM Sans',sans-serif" }}>↑ First</button>
          )}
          <button type="button" aria-label={`Remove ${a}`} onClick={() => { const next = chips.filter((_, j) => j !== i); setChips(next); emit(next, draft); }}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--k-9ca3af)', fontSize: 15, lineHeight: 1, padding: '0 4px', minWidth: 0, minHeight: 0 }}>×</button>
        </span>
      ))}
      <input
        ref={inputRef}
        value={draft} autoFocus={autoFocus} inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-label={label}
        placeholder={chips.length ? (narrow ? 'Add another…' : '') : placeholder}
        onFocus={() => setFocused(true)}
        onChange={e => {
          const v = e.target.value;
          setSel(0);
          // A typed or pasted delimiter commits what came before it.
          if (/[,;\s]$/.test(v) && ADDR_VALID.test(v)) {
            const parts = splitAddrs(v.replace(/\s+/g, ','));
            const next = [...chips, ...parts.filter(p => ADDR_VALID.test(p) && !chips.some(c => c.toLowerCase() === p.toLowerCase()))];
            setChips(next); setDraft(''); emit(next, '');
          } else { setDraft(v); emit(chips, v); }
        }}
        onKeyDown={e => {
          if (sugg.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setSel(s => (e.key === 'ArrowDown' ? (s + 1) % sugg.length : (s - 1 + sugg.length) % sugg.length)); }
          else if ((e.key === 'Enter' || e.key === 'Tab') && sugg.length && !e.shiftKey && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); addChip(sugg[Math.min(sel, sugg.length - 1)].email); }
          else if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
          else if (e.key === 'Escape' && sugg.length) { e.stopPropagation(); setDraft(''); emit(chips, ''); }
          else if (e.key === 'Backspace' && !draft && chips.length) { const next = chips.slice(0, -1); setChips(next); emit(next, ''); }
        }}
        onBlur={() => { setFocused(false); commit(); }}
        style={{ flex: narrow && chips.length ? '1 1 90px' : '1 1 140px', minWidth: narrow && chips.length ? 70 : 120, border: 'none', outline: 'none', background: 'transparent', fontSize: narrow && chips.length ? 13.5 : 14, color: bad ? 'var(--k-dc2626)' : 'var(--k-111)', fontFamily: "'DM Sans',sans-serif", padding: narrow && chips.length ? '2px 2px' : '6px 2px' }}
      />
      {sugg.length > 0 && (
        <div role="listbox" style={{ flexBasis: '100%', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, background: 'var(--k-fff)', boxShadow: '0 6px 20px rgba(0,0,0,.10)', overflow: 'hidden', marginBottom: 4 }}>
          {sugg.map((s, i) => (
            <div key={s.email} role="option" aria-selected={i === sel}
              // mousedown (not click) so the input doesn't blur — and commit a half-typed draft — first
              onMouseDown={e => { e.preventDefault(); addChip(s.email); }}
              onMouseEnter={() => setSel(i)}
              style={{ display: 'flex', ...(narrow ? { flexDirection: 'column' as const, alignItems: 'flex-start', gap: 1, padding: '8px 12px', minHeight: 48, justifyContent: 'center' } : { alignItems: 'baseline', gap: 8, padding: '9px 12px', minHeight: 40 }), cursor: 'pointer', background: i === sel ? 'var(--k-fdf6e8)' : 'transparent' }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--k-111)', whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name}</span>
              <span style={{ fontSize: 13, color: 'var(--k-6b7280)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>{s.email}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export type EmailComposerProps = {
  isMobile: boolean;
  variant?: 'card' | 'dock';
  title: string;
  replyingTo?: string | null;
  /** The contact's main address: first on the To line until the person takes it off or puts another one first. */
  to?: string;
  toName?: string;
  /** True once `to` was taken off or moved: from then on every To address, in order, is in `moreTo`. */
  toFree?: boolean; setToFree?: (free: boolean) => void;
  /** Every address known for this contact (main, other saved ones, ones they have written from): offered under To. */
  choices?: string[];
  /** Other people on this deal (tagged contacts): one click adds them to To. */
  quickAdd?: Array<{ name: string; email: string }>;
  moreTo: string; setMoreTo: (v: string) => void;
  cc: string; setCc: (v: string) => void;
  bcc?: string; setBcc?: (v: string) => void;
  individual: boolean; setIndividual: (v: boolean) => void;
  subject: string; setSubject: (v: string) => void;
  subjectReadOnly?: boolean;
  autoCcLabel?: string;
  mergeName?: string;
  mergeProperty?: string;
  suggest?: (q: string) => Suggestion[];
  nameFor?: (email: string) => string | undefined;
  draftKey?: string;
  draftContext?: DraftContext;
  notify?: (msg: string) => void;
  bodyRef: React.RefObject<HTMLDivElement | null>;
  attachments: File[]; setAttachments: React.Dispatch<React.SetStateAction<File[]>>;
  // Documents from the deal's Docs tab, attached server-side at send (no download). Omit to hide the button.
  crmFiles?: { ctx: { dealId?: string; clientId?: string; email?: string; searchable?: boolean }; items: CrmAttachItem[]; setItems: React.Dispatch<React.SetStateAction<CrmAttachItem[]>> };
  signature?: string | null;
  onSyncSignature: () => void;
  followUp?: number; setFollowUp?: (days: number) => void;
  sending: boolean;
  sendLabel?: string;
  // `opts.confirmRepeat` = the person answered the repeat warning with "Send again"; `opts.draft` = the saved draft this email was written
  // in and its version: pass both on in the request (spread draftFields(opts)). Hand back { repeat } when the server refused because these
  // people already got this email, or { draft: draftRefusal(json) } when it refused because of the draft, and show no error for either.
  onSend: (opts?: SendOpts) => SendResult | Promise<SendResult>;
  // "Send later": hand back the chosen moment (ISO) and how to describe it. Omit to hide the button.
  onSchedule?: (whenIso: string, label: string, opts?: SendOpts) => SendResult | Promise<SendResult>;
  /** Asked when Send is pressed, before the countdown: has anyone here already had this email? The host knows what it would post. Omit to skip (the server still checks). */
  repeatCheck?: () => Promise<RepeatInfo | null>;
  /** Changes whenever the window holding this composer comes back into view (restored from minimized, back from its Drafts list). Send ignores clicks for a moment after. */
  armKey?: string | number;
  onDiscard: () => void;
};

const UNDO_SECONDS = 5;
const ALSO_OPEN = 'Also open in another window';
// The two buttons in the note shown when this window's copy of a draft may not be saved or sent until the person chooses (words: lib/draft-hold.ts).
const holdBtn = (main: boolean, mobile: boolean): React.CSSProperties => ({
  minHeight: mobile ? 44 : 34, padding: '0 14px', borderRadius: 9, fontSize: 13.5, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap', flex: mobile ? '1 1 0' : undefined,
  border: main ? '1px solid var(--k-111)' : '1px solid var(--k-d1d5db)', background: main ? 'var(--k-111)' : 'var(--k-fff)', color: main ? 'var(--k-fff)' : 'var(--k-374151)',
});
// A click meant for something else must not send: Send ignores clicks this long after the composer appears, changes between its
// phone and desktop shape, or the browser window comes to the front (the click that woke the window). The keyboard shortcut is deliberate, so it is not held.
const TAP_GUARD_MS = 500;

// "Remind me if no reply" — the choice sticks (per browser) so agents who always follow up set it once.
const FOLLOW_UP_KEY = 'crm_email_followup_v1';
export const FOLLOW_UP_CHOICES: { days: number; label: string }[] = [
  { days: 0, label: 'No reminder' }, { days: 2, label: 'in 2 days' }, { days: 3, label: 'in 3 days' }, { days: 7, label: 'in 1 week' }, { days: 14, label: 'in 2 weeks' },
];
export function loadFollowUp(): number {
  try { const n = Number(localStorage.getItem(FOLLOW_UP_KEY)); return FOLLOW_UP_CHOICES.some(c => c.days === n) ? n : 0; } catch { return 0; }
}
export function saveFollowUp(days: number) { try { localStorage.setItem(FOLLOW_UP_KEY, String(days)); } catch { /* private mode */ } }

export default function EmailComposer(p: EmailComposerProps) {
  const dock = p.variant === 'dock';
  // The address that is put first by itself. Empty once it was removed or moved (p.toFree), and in windows with no contact.
  const to = p.toFree ? '' : (p.to ?? '');
  const hasTo = !!to;
  const toValue = to ? [to, p.moreTo].filter(x => x.trim()).join(', ') : p.moreTo;
  const changeTo = (v: string) => {
    if (!to) { p.setMoreTo(v); return; }
    if (v === to) { p.setMoreTo(''); return; }
    if (v.startsWith(`${to}, `)) { p.setMoreTo(v.slice(to.length + 2)); return; }
    p.setToFree?.(true); p.setMoreTo(v);   // the main address is no longer first, or no longer there
  };
  const chipFor = (a: string) => {
    const main = !!p.to && a.toLowerCase() === p.to.toLowerCase();
    if (main) return { text: p.toName && !(p.isMobile && (p.choices?.length ?? 0) > 1) ? `${p.toName} · ${a}` : a, main };
    return p.choices?.some(c => c.toLowerCase() === a.toLowerCase()) ? { text: a } : undefined;
  };
  const [showCc, setShowCc] = useState(() => p.cc.trim().length > 0);
  const [showBcc, setShowBcc] = useState(() => (p.bcc ?? '').trim().length > 0);
  const [showMore, setShowMore] = useState(false);
  // Desktop: the bottom bar hosts the Gmail-style tool icons (EmailToolbar portals into this element).
  const [slotEl, setSlotEl] = useState<HTMLElement | null>(null);
  // Desktop: the formatting row is tucked behind "Aa" (like Gmail); remember whether this agent likes it open.
  useEffect(() => { if (p.isMobile) return; try { if (localStorage.getItem('crm-email-format') === '1') setShowMore(true); } catch { /* private mode */ } }, [p.isMobile]);
  const toggleMore = () => setShowMore(v => { const n = !v; if (!p.isMobile) { try { localStorage.setItem('crm-email-format', n ? '1' : '0'); } catch { /* ignore */ } } return n; });
  const [showTpl, setShowTpl] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [mine, setMine] = useState<Tpl[]>(() => loadMine()); // until the server answers (or if it can't), what this browser has
  const [team, setTeam] = useState<Tpl[]>([]);               // templates teammates chose to share
  // Templates now live on the server (so they follow you to your phone and can be shared). Anything that only lived in this
  // browser is imported once, then kept aside rather than deleted.
  useEffect(() => {
    let live = true;
    const get = async () => { const r = await fetch('/api/crm/email-snippets'); if (!r.ok) throw new Error(String(r.status)); return (await r.json()).snippets as Array<{ id: string; name: string; subject: string; body_html: string; shared: boolean; mine: boolean; by: string }>; };
    (async () => {
      try {
        let list = await get();
        const local = loadMine();
        if (local.length) {
          const have = new Set(list.filter(x => x.mine).map(x => x.name));
          const fresh = local.filter(t => !have.has(t.name));
          if (fresh.length) { await fetch('/api/crm/email-snippets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ import: fresh }) }); list = await get(); }
          try { localStorage.setItem(TPL_KEY + '_imported', localStorage.getItem(TPL_KEY) ?? ''); localStorage.removeItem(TPL_KEY); } catch { /* ignore */ }
        }
        if (!live) return;
        const toTpl = (x: (typeof list)[number]): Tpl => ({ id: x.id, name: x.name, subject: x.subject, body: x.body_html, shared: x.shared, by: x.by });
        setMine(list.filter(x => x.mine).map(toTpl)); setTeam(list.filter(x => !x.mine).map(toTpl));
      } catch { /* offline or not signed in: keep this browser's own templates */ }
    })();
    return () => { live = false; };
  }, []);
  const [count, setCount] = useState<number | null>(null);
  const countRef = useRef<number | null>(null);
  countRef.current = count;
  const [checking, setChecking] = useState(false); // asking the server whether these people already got this email (before the countdown)
  const checkingRef = useRef(false);
  const okRepeat = useRef<string | undefined>(undefined); // the earlier email the person said "Send again" about, for the send that follows
  const undoRef = useRef<HTMLButtonElement>(null);
  // Tap guard: when Send last became "new" under the pointer (see TAP_GUARD_MS).
  const armedAt = useRef(Date.now());
  useEffect(() => { armedAt.current = Date.now(); }, [p.isMobile, p.armKey]);
  useEffect(() => {
    const arm = () => { armedAt.current = Date.now(); };
    // Only a change of WIDTH counts as the window changing shape: on a phone the on-screen keyboard opening or closing changes the
    // height, and that must never swallow a real tap on Send.
    let width = window.innerWidth;
    const onResize = () => { if (window.innerWidth !== width) { width = window.innerWidth; arm(); } };
    const onShow = () => { if (document.visibilityState === 'visible') arm(); };
    window.addEventListener('focus', arm); window.addEventListener('resize', onResize); document.addEventListener('visibilitychange', onShow);
    return () => { window.removeEventListener('focus', arm); window.removeEventListener('resize', onResize); document.removeEventListener('visibilitychange', onShow); };
  }, []);
  const [draftNote, setDraftNote] = useState('');
  const attachRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sigOpen, setSigOpen] = useState(false);
  const attachCount = p.attachments.length + (p.crmFiles?.items.length ?? 0);
  // Everything going out, in one list for the preview cards (computer files first, then CRM documents).
  const previewItems = useMemo<PreviewItem[]>(() => [
    ...p.attachments.map((f, i) => ({ key: `local:${i}:${f.name}:${f.size}`, name: f.name, size: f.size, mime: f.type, source: 'From your computer', date: f.lastModified, file: f })),
    ...(p.crmFiles?.items ?? []).map(it => ({ key: `${it.kind}:${it.id}`, name: it.name, size: it.size, mime: it.type, source: it.sub ?? 'From the CRM', date: it.updated, ref: { kind: it.kind, id: it.id } })),
  ], [p.attachments, p.crmFiles?.items]);
  const subjRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const bcc = p.bcc ?? '';
  const hasExtras = (hasTo ? p.moreTo.trim().length > 0 : splitAddrs(p.moreTo).length > 1) || p.cc.trim().length > 0;

  // A reply-all fills Cc from outside; make sure it is visible.
  useEffect(() => { if (p.cc.trim()) setShowCc(true); }, [p.cc]);
  useEffect(() => { if (bcc.trim()) setShowBcc(true); }, [bcc]);

  const cmd = (c: string, v?: string) => { p.bodyRef.current?.focus(); document.execCommand(c, false, v); };
  const tb = (extra?: React.CSSProperties): React.CSSProperties => ({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: p.isMobile ? 40 : 32, height: p.isMobile ? 40 : 32, padding: '0 6px', background: 'none', border: 'none', borderRadius: 6, cursor: 'pointer', color: 'var(--k-374151)', fontSize: 14, fontFamily: "'DM Sans',sans-serif", ...extra });
  const sep = <span style={{ width: 1, height: 18, background: 'var(--k-e5e7eb)', margin: '0 4px', flexShrink: 0 }} />;

  // ── draft: restore on open, autosave as you type, keep it when the window is closed ──
  const lastRef = useRef({ subject: p.subject, to, moreTo: p.moreTo, cc: p.cc, bcc });
  lastRef.current = { subject: p.subject, to, moreTo: p.moreTo, cc: p.cc, bcc };
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // By the time a closing window's cleanup runs, React has detached the editor element — so keep a copy of what
  // was typed, or closing would read an empty body and wipe the very draft it is meant to keep.
  const mirror = useRef({ html: '', text: '' });
  // Opening another draft swaps the window in one step, and the shared ref then points at the NEW window's empty editor while this
  // one is closing. A closing window reads only its own editor (`ownBody`), or it would delete its draft as "empty".
  const ownBody = useRef<HTMLDivElement | null>(null);
  const closing = useRef(false);
  const syncMirror = () => { const el = p.bodyRef.current; if (el && !(closing.current && el !== ownBody.current)) mirror.current = { html: el.innerHTML.trim(), text: (el.innerText ?? '').trim() }; };
  const firing = useRef(false); // a send is in flight: don't re-save the text that is on its way out
  const filesRef = useRef<CrmAttachItem[]>([]); filesRef.current = p.crmFiles?.items ?? []; // the newest attached CRM files, for the delayed autosave
  const contextRef = useRef(p.draftContext); contextRef.current = p.draftContext; // likewise: the closing save must not store an older context

  // Draft guard (lib/draft-guard.ts). This window remembers which saved version of the draft its text started from (`baseRef`) and says
  // so with every save, discard and send, so it can never overwrite a version it has not seen or send one that already went. When the
  // stored draft turns out to be a different version, or sent, or gone, the window goes "on hold": nothing is saved or sent from it
  // until the person picks one of the two buttons in the note above Send.
  const wid = useMemo(() => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, []); // this window, to tell its own saves from another's
  const baseRef = useRef<number | null>(null);
  const baseRead = useRef(false);
  if (!baseRead.current && typeof window !== 'undefined') { baseRead.current = true; baseRef.current = p.draftKey ? draftRev(p.draftKey) : null; }
  const [hold, setHoldState] = useState<DraftHold | null>(null);
  const holdRef = useRef<DraftHold | null>(null);
  const [answering, setAnswering] = useState(false);
  const dead = useRef(false);                     // this copy was thrown away: the closing save must not bring it back
  const inStep = useRef<string | null>(null);     // everything in the draft as it was when last known to match the saved version
  const written = useRef<string | null>(null);    // the same, as last written to this browser's copy
  const pushing = useRef(false), pushAgain = useRef(false);
  const [peers, setPeers] = useState<string[]>([]); // other windows of this browser with this same draft open
  const stampOf = (v: { subject: string; to: string; moreTo: string; cc: string; bcc: string; html: string; files: Array<{ kind: string; id: string }> }) =>
    JSON.stringify([v.subject, v.to, v.moreTo, v.cc, v.bcc, v.html, v.files.map(f => `${f.kind}:${f.id}`).join(',')]);
  const stampNow = () => { const l = lastRef.current; return stampOf({ subject: l.subject, to: l.to, moreTo: l.moreTo, cc: l.cc, bcc: l.bcc, html: mirror.current.html, files: filesRef.current }); };
  // Does the stored draft say exactly what is on screen, with the same CRM documents attached? (Its text goes through the same cleaning
  // the editor applies, so only real differences count.)
  const sameAsEditor = (s: ServerDraft) => {
    const l = lastRef.current; const box = document.createElement('div'); box.innerHTML = s.draft.bodyHtml ? sanitizeHtml(s.draft.bodyHtml) : '';
    const here: DraftText = { subject: l.subject, to: l.to, moreTo: l.moreTo, cc: l.cc, bcc: l.bcc, bodyHtml: mirror.current.html, files: p.crmFiles ? draftFilesKey(filesRef.current) : '' };
    return sameDraftText({ ...s.draft, bodyHtml: box.innerHTML.trim(), files: p.crmFiles ? draftFilesKey(s.draft.context.files) : '' }, here);
  };
  const enterHold = (h: DraftHold) => {
    holdRef.current = h; setHoldState(h);
    setDraftNote(n => (n === 'Saving…' ? 'Saved on this device' : n));   // the save was refused: what was typed is kept here, not on the server
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    // A countdown that is running stops: this copy does not go out until the person has chosen.
    if (countRef.current !== null && countRef.current > 0) { setCount(null); p.notify?.('Send stopped: this draft changed somewhere else. See the note above the Send button.'); }
  };
  const clearHold = () => { holdRef.current = null; setHoldState(null); };
  // Send this browser's copy to the server, one request at a time, each naming the version the one before it made.
  const pushLoop = async () => {
    const key = p.draftKey;
    if (!key) return;
    if (pushing.current) { pushAgain.current = true; return; }
    pushing.current = true;
    try {
      do {
        pushAgain.current = false;
        if (holdRef.current || dead.current || !getDraft(key)) break;
        const sent = written.current;
        const r = await pushDraft(key, { base: baseRef.current, by: wid });
        if (r.ok) { baseRef.current = r.rev; inStep.current = sent; setDraftNote(n => (n === 'Saving…' || n === 'Saved on this device' ? 'Draft saved' : n)); }
        else if ('hold' in r) { enterHold(r.hold); break; }
        else { setDraftNote(n => (n === 'Saving…' ? 'Saved on this device' : n)); break; }
      } while (pushAgain.current);
    } finally { pushing.current = false; }
  };
  const saveNow = (leaving?: 'close' | 'page') => {
    const key = p.draftKey;
    if (!key || firing.current || holdRef.current || dead.current) return;
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    syncMirror();
    const html = mirror.current.html;
    const text = mirror.current.text;
    const l = lastRef.current;
    // Only a draft with body text is worth keeping — and it stops a just-sent email leaving a subject-only ghost behind.
    if (!text) {
      if (getDraft(key) || baseRef.current !== null) deleteDraft(key, { base: baseRef.current, by: wid });
      baseRef.current = null; inStep.current = null; written.current = null;
      setDraftNote(''); return;
    }
    const s = stampNow();
    // Nothing changed since it was last saved or loaded: opening a draft and closing it again must not make a new version of it.
    if (s === inStep.current) return;
    if (s !== written.current || !getDraft(key)) {
      const files = filesRef.current.map(f => ({ kind: f.kind, id: f.id, name: f.name, size: f.size, type: f.type, ...(f.sub ? { sub: f.sub } : {}) }));
      writeLocalDraft({ key, subject: l.subject, to: l.to, moreTo: l.moreTo, cc: l.cc, bcc: l.bcc, bodyHtml: html, context: { ...(contextRef.current ?? { kind: 'dock' }), ...(files.length ? { files } : {}) } }, { base: baseRef.current });
      written.current = s;
    }
    setDraftNote('Saving…');
    // Leaving: this window will not be here for the answer, so the browser's own record of the version is used (it was set one line up).
    if (leaving) void pushDraft(key, { by: wid, keepalive: leaving === 'page' }); else void pushLoop();
  };
  const attachedKey = (p.crmFiles?.items ?? []).map(f => `${f.kind}:${f.id}`).join(',');
  const mountedOnce = useRef(false);
  useEffect(() => { if (!mountedOnce.current) { mountedOnce.current = true; return; } scheduleSave(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [attachedKey]);
  const scheduleSave = () => {
    if (!p.draftKey || holdRef.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(saveNow, 1200);
  };
  // `why: 'sent'` = the email went out (or was scheduled): other windows showing this draft are told so.
  const clearDraft = (why: 'sent' | 'discarded' = 'discarded') => {
    mirror.current = { html: '', text: '' };
    if (p.draftKey) {
      if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
      deleteDraft(p.draftKey, { base: baseRef.current, by: wid, reason: why });
      baseRef.current = null; inStep.current = null; written.current = null;
    }
    setDraftNote('');
  };
  useEffect(() => {
    if (!p.draftKey) return;
    const d = getDraft(p.draftKey);
    const body = p.bodyRef.current;
    if (d && body && !(body.innerText ?? '').trim()) {
      if (d.bodyHtml) { body.innerHTML = sanitizeHtml(d.bodyHtml); syncMirror(); }
      if (!p.subjectReadOnly && !p.subject.trim() && d.subject) p.setSubject(d.subject);
      // Recipients only come back if the caller didn't already fill them (a reply-all does).
      if (!p.moreTo.trim() && d.moreTo) { p.setMoreTo(d.moreTo); if (!d.to) p.setToFree?.(true); }
      if (!p.cc.trim() && d.cc) { p.setCc(d.cc); setShowCc(true); }
      if (!bcc.trim() && d.bcc && p.setBcc) { p.setBcc(d.bcc); setShowBcc(true); }
      if (d.context.files?.length && p.crmFiles && !p.crmFiles.items.length) p.crmFiles.setItems(d.context.files as CrmAttachItem[]);
      // What the saved draft looks like once it is in the editor. If the copy here is in step with the server, an unchanged window saves nothing.
      if (!draftUnsynced(p.draftKey)) inStep.current = written.current = stampOf({ subject: d.subject, to: d.to, moreTo: d.moreTo, cc: d.cc, bcc: d.bcc, html: mirror.current.html, files: d.context.files ?? [] });
      setDraftNote('Draft restored');
    }
    ownBody.current = body; closing.current = false;
    return () => { closing.current = true; saveNow('close'); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { scheduleSave(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [p.subject, to, p.moreTo, p.cc, bcc]);
  // Leaving the page (a reload, closing the tab): keep what was typed in the last second, which the delayed save has not written yet.
  const saveNowRef = useRef(saveNow); saveNowRef.current = saveNow;
  useEffect(() => {
    const on = () => saveNowRef.current('page');
    window.addEventListener('pagehide', on);
    return () => window.removeEventListener('pagehide', on);
  }, []);

  // Put a version of the draft from the server into this window (the person chose it, or nothing unsaved was here).
  const loadVersion = (s: ServerDraft) => {
    const key = p.draftKey, body = p.bodyRef.current;
    if (!key || !body) return;
    const d = s.draft;
    body.innerHTML = d.bodyHtml ? sanitizeHtml(d.bodyHtml) : '';
    syncMirror();
    if (!p.subjectReadOnly) p.setSubject(d.subject);
    p.setMoreTo(d.moreTo);
    const free = !d.to && !!d.moreTo.trim();   // saved with the main address taken off or moved
    p.setToFree?.(free);
    p.setCc(d.cc); if (d.cc.trim()) setShowCc(true);
    if (p.setBcc) { p.setBcc(d.bcc); if (d.bcc.trim()) setShowBcc(true); }
    const files = (d.context.files ?? []) as CrmAttachItem[];
    p.crmFiles?.setItems(files);
    takeServerDraft(key, s);
    baseRef.current = s.rev;
    inStep.current = written.current = stampOf({ subject: p.subjectReadOnly ? p.subject : d.subject, to: free ? '' : (p.to ?? ''), moreTo: d.moreTo, cc: d.cc, bcc: p.setBcc ? d.bcc : bcc, html: mirror.current.html, files: p.crmFiles ? files : [] });
    clearHold();
    setDraftNote('Draft updated');
  };
  // Ask the server what is stored under this draft's name now, and compare it with what this window holds. Run when the window opens,
  // when it comes back to the front, and when another window says it saved. Never changes text that has not been saved.
  const freshBusy = useRef(false);
  const checkFresh = async () => {
    const key = p.draftKey;
    if (!key || firing.current || dead.current || freshBusy.current) return;
    freshBusy.current = true;
    try {
      await draftSettled(key);               // this window's own save lands first
      if (pushing.current) return;           // still saving: the save's own answer will say
      const f = await fetchDraft(key);
      if (!f || dead.current || firing.current || pushing.current) return;
      syncMirror();
      const base = baseRef.current;
      if (f.row) {
        if (base !== null && f.row.rev === base) return;                       // the version this window has: nothing happened elsewhere
        if (holdRef.current) { if (holdRef.current.kind === 'changed') enterHold({ kind: 'changed', rev: f.row.rev, at: f.row.updatedAt }); return; }
        if (sameAsEditor(f.row)) {                                            // the same words (this draft's own text, saved by another road)
          // This browser's stored copy becomes that version too (it may still hold what was here a second ago).
          baseRef.current = f.row.rev; takeServerDraft(key, f.row); inStep.current = written.current = stampNow(); return;
        }
        const untouched = inStep.current !== null ? stampNow() === inStep.current : !mirror.current.text;
        if (untouched) { loadVersion(f.row); return; }                        // nothing unsaved here: simply show the newer version
        enterHold({ kind: 'changed', rev: f.row.rev, at: f.row.updatedAt });
        return;
      }
      // Nothing is stored under this name now.
      if (base === null) return;                                              // this window's text has not reached the server yet
      const m = f.mark && f.mark.rev >= base ? f.mark : null;
      if (m && m.how === 'sending' && Date.now() - Date.parse(m.sent_at) < SENDING_FRESH_MS) return;   // on its way out from another window right now
      enterHold(m ? { kind: m.how === 'sending' ? 'unknown' : 'sent', at: Date.parse(m.sent_at), how: m.how } : { kind: 'gone' });
    } finally { freshBusy.current = false; }
  };
  const checkFreshRef = useRef(checkFresh); checkFreshRef.current = checkFresh;
  const enterHoldRef = useRef(enterHold); enterHoldRef.current = enterHold;
  useEffect(() => {
    const key = p.draftKey;
    if (!key) return;
    const release = holdDraftOpen(key);
    const off = onDraftEvent(e => {
      if (e.key !== key || e.by === wid) return;
      if (e.t === 'open') { setPeers(a => (a.includes(e.by) ? a : [...a, e.by])); announceDraft({ t: 'here', key, by: wid }); }
      else if (e.t === 'here') setPeers(a => (a.includes(e.by) ? a : [...a, e.by]));
      else if (e.t === 'closed') setPeers(a => a.filter(x => x !== e.by));
      else if (e.t === 'saved') void checkFreshRef.current();
      // Sent or discarded in another window. Only if it is about the version this window has (or a later one): the same name is reused for the next email.
      else if (baseRef.current !== null && !firing.current && (e.rev === null || e.rev === undefined || e.rev >= baseRef.current)) {
        enterHoldRef.current(e.t === 'sent' ? { kind: 'sent', at: e.at ?? Date.now() } : { kind: 'gone' });
      }
    });
    announceDraft({ t: 'open', key, by: wid });
    const first = setTimeout(() => void checkFreshRef.current(), 500);
    let last = 0;
    const onFront = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 4000) return;
      last = Date.now();
      setPeers([]); announceDraft({ t: 'open', key, by: wid });   // who else still has it open
      void checkFreshRef.current();                                 // and did another device change or send it
    };
    window.addEventListener('focus', onFront); document.addEventListener('visibilitychange', onFront);
    return () => { clearTimeout(first); off(); release(); announceDraft({ t: 'closed', key, by: wid }); window.removeEventListener('focus', onFront); document.removeEventListener('visibilitychange', onFront); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The two answers to "changed somewhere else", and the two to "already sent" / "discarded somewhere else".
  const goneNow = (f: { mark: { rev: number; sent_at: string; how: string } | null }) => {
    const base = baseRef.current, m = f.mark && (base === null || f.mark.rev >= base) ? f.mark : null;
    enterHold(m ? { kind: m.how === 'sending' ? 'unknown' : 'sent', at: Date.parse(m.sent_at), how: m.how } : { kind: 'gone' });
  };
  const answer = async (which: 'theirs' | 'mine') => {
    const key = p.draftKey;
    if (!key || answering) return;
    setAnswering(true);
    try {
      const f = await fetchDraft(key);
      if (!f) { p.notify?.('Could not reach the CRM just now. Check your connection and try again.'); return; }
      if (!f.row) { goneNow(f); return; }                                       // it was sent or discarded since the note appeared
      if (which === 'theirs') { loadVersion(f.row); return; }
      // Keep mine: save this window's text over the version stored now. It was shown and chosen, so it is not a blind overwrite.
      baseRef.current = f.row.rev; inStep.current = null; written.current = null;
      clearHold(); saveNow();
    } finally { setAnswering(false); }
  };
  const dropCopy = () => {
    if (!p.draftKey) return;
    dead.current = true;
    mirror.current = { html: '', text: '' };
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    dropLocalDraft(p.draftKey);
    clearHold(); setDraftNote('');
    p.onDiscard();
  };
  const keepAsNew = () => {
    baseRef.current = null; inStep.current = null; written.current = null;
    clearHold(); saveNow();
    p.notify?.('Kept as a new draft.');
  };
  // Before a send: let the draft's last save land, so the send can name the version it is sending.
  const settleDraft = async () => {
    const key = p.draftKey;
    if (!key) return;
    const until = Date.now() + 6000;
    do {
      await Promise.race([draftSettled(key), new Promise(r => setTimeout(r, Math.max(0, until - Date.now())))]);
      await new Promise(r => setTimeout(r, 0));
    } while (pushing.current && Date.now() < until);
  };
  const draftNow = () => (p.draftKey && baseRef.current !== null ? { key: p.draftKey, rev: baseRef.current } : undefined);
  // The server would not send because of the draft's state: show why, with the choices. `retry` sends again (once) when "changed" turns
  // out to be this window's own last save landing a moment late.
  const refused = async (d: DraftRefusal, retry?: () => SendResult | Promise<SendResult>): Promise<void> => {
    if (d.code === 'DRAFT_SENDING') { p.notify?.(d.error ?? 'This email is being sent from another window right now.'); return; }
    if (d.code === 'DRAFT_CHANGED' && p.draftKey) {
      const f = await fetchDraft(p.draftKey);
      syncMirror();
      if (f?.row && retry && sameAsEditor(f.row)) {
        baseRef.current = f.row.rev;
        const again = await retry();
        if (again && again.draft) await refused(again.draft);
        else if (again && again.repeat) p.notify?.('Not sent: another copy went out in the meantime. Check your Sent folder first.');
        return;
      }
      if (f?.row) { enterHold({ kind: 'changed', rev: f.row.rev, at: f.row.updatedAt }); return; }
      if (f) { goneNow(f); return; }
    }
    if (d.code === 'DRAFT_UNKNOWN' && d.error) p.notify?.(d.error);
    const at = d.at && !isNaN(Date.parse(d.at)) ? Date.parse(d.at) : Date.now();
    enterHold(d.code === 'DRAFT_CHANGED' ? { kind: 'changed', rev: d.rev ?? 0, at } : d.code === 'DRAFT_SENT' ? { kind: 'sent', at, how: d.how } : d.code === 'DRAFT_UNKNOWN' ? { kind: 'unknown', at } : { kind: 'gone' });
  };

  // Phones: while writing, publish how tall the on-screen keyboard is (--kb) so the Send bar, which sticks to the bottom of
  // its scrolling card, rides just above the keyboard instead of hiding behind it. A fixed/sticky box follows the full-height
  // layout on iOS and Chrome Android, not the part of the screen you can still see.
  useEffect(() => {
    const v = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!p.isMobile || !v) return;
    const on = () => document.documentElement.style.setProperty('--kb', `${Math.max(0, Math.round(window.innerHeight - v.height - v.offsetTop))}px`);
    on();
    v.addEventListener('resize', on); v.addEventListener('scroll', on);
    return () => { v.removeEventListener('resize', on); v.removeEventListener('scroll', on); document.documentElement.style.removeProperty('--kb'); };
  }, [p.isMobile]);

  // ── undo send ──
  useEffect(() => {
    if (count === null) return;
    if (count > 0) { const t = setTimeout(() => setCount(c => (c === null ? null : c - 1)), 1000); return () => clearTimeout(t); }
    // count === 0: time's up — send for real.
    setCount(null);
    firing.current = true;
    (async () => {
      try {
        await settleDraft();
        if (holdRef.current) return;   // it changed somewhere else during the countdown: the note is showing and nothing goes
        let res = await p.onSend({ confirmRepeat: okRepeat.current, draft: draftNow() });
        // The server found a repeat the check at the click did not (it was slow, or another copy went out during the countdown): ask now.
        if (res && res.repeat) {
          const again = res.repeat;
          res = (await repeatDialog(again, { names: p.nameFor })) ? await p.onSend({ confirmRepeat: again.token, draft: draftNow() }) : undefined;
          if (res && res.repeat) p.notify?.('Not sent: another copy went out in the meantime. Check your Sent folder first.');
        }
        // Another window already sent this draft, is sending it, or changed it: nothing went from here.
        if (res && res.draft) { const keep = okRepeat.current; await refused(res.draft, () => p.onSend({ confirmRepeat: keep, draft: draftNow() })); }
      } finally {
        okRepeat.current = undefined;
        // The caller empties the editor once a send succeeds; that is our cue the draft is spent.
        const el = p.bodyRef.current;
        firing.current = false;
        if (!el || !(el.innerText ?? '').trim()) clearDraft('sent'); else saveNow();
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);
  useEffect(() => () => {
    if (countRef.current !== null && countRef.current > 0) p.notify?.('Send cancelled — the window was closed before it went out. Your draft is saved.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // While the countdown runs it is listed for the Undo bar that follows you (PendingSendBar), which shows it only when this
  // composer's own Undo cannot be reached: the window was minimized, switched to its Drafts list, or is covered.
  const pending = useRef<ReturnType<typeof addPendingSend> | null>(null);
  useEffect(() => {
    if (count === null || count <= 0) { pending.current?.remove(); pending.current = null; return; }
    if (pending.current) { pending.current.update(count); return; }
    const people = [to ? (p.toName || to) : '', ...splitAddrs(p.moreTo), ...splitAddrs(p.cc), ...splitAddrs(p.bcc ?? '')].filter(Boolean).map(a => p.nameFor?.(a) ?? chipLabel(a));
    pending.current = addPendingSend({ label: sendingToLabel(people), seconds: count, undo: () => setCount(null), reachable: () => elementReachable(undoRef.current) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);
  useEffect(() => () => { pending.current?.remove(); pending.current = null; }, []);

  // A half-typed address ("mike@") sits in the recipient string until it is finished; catch it here, before a Gmail error does.
  const badRecipient = () => [...splitAddrs(p.moreTo), ...splitAddrs(p.cc), ...splitAddrs(p.bcc ?? '')].find(a => !ADDR_VALID.test(a));
  // Has anyone here already had this email? Asked before the countdown (and before Send later stores it). true = go ahead.
  const clearOfRepeat = async (again?: string): Promise<boolean> => {
    okRepeat.current = undefined;
    if (!p.repeatCheck) return true;
    setChecking(true);
    let found: RepeatInfo | null = null;
    try { found = await p.repeatCheck(); } catch { /* the send itself checks again */ } finally { setChecking(false); }
    if (!found) return true;
    if (!(await repeatDialog(found, { names: p.nameFor, again }))) return false;
    okRepeat.current = found.token;
    return true;
  };
  const onHold = () => { if (!holdRef.current) return false; p.notify?.('First choose what to do with this draft: see the note above the Send button.'); return true; };
  const trySend = async (via: 'click' | 'key' = 'click') => {
    if (p.sending || count !== null || checkingRef.current) return;
    if (via === 'click' && Date.now() - armedAt.current < TAP_GUARD_MS) return;
    if (onHold()) return;
    checkingRef.current = true;
    try { await trySendNow(); } finally { checkingRef.current = false; }
  };
  const trySendNow = async () => {
    const text = (p.bodyRef.current?.innerText ?? '').trim();
    if (!hasTo && !p.moreTo.trim()) { p.notify?.('Add at least one recipient'); return; }
    { const bad = badRecipient(); if (bad) { p.notify?.(`“${bad}” isn’t a complete email address — fix or remove it`); return; } }
    if (!p.subjectReadOnly && !p.subject.trim()) { p.notify?.('Add a subject first'); subjRef.current?.focus(); return; }
    if (!text && attachCount === 0) { p.notify?.('Write a message first'); p.bodyRef.current?.focus(); return; }
    if (/\battach(ed|ment|ments|ing)?\b/i.test(text) && attachCount === 0
      && !(await confirmDialog('You mentioned an attachment, but nothing is attached. Send anyway?', { confirmLabel: 'Send anyway' }))) return;
    const drafty = sendWarnings(previewItems).filter(w => w.level === 'draft');
    if (drafty.length && !(await confirmDialog(`Before you send:\n\n${drafty.map(w => `• ${w.text}`).join('\n')}\n\nSend anyway?`, { confirmLabel: 'Send anyway' }))) return;
    if (!(await clearOfRepeat())) return;
    if (p.sending || countRef.current !== null || holdRef.current) return;
    saveNow();
    setCount(UNDO_SECONDS);
  };

  // Send later — everything is Central time, like the rest of the CRM.
  const trySchedule = async (iso: string, label: string) => {
    setSchedOpen(false);
    if (!p.onSchedule || p.sending || count !== null || checkingRef.current) return;
    if (onHold()) return;
    checkingRef.current = true;
    try { await tryScheduleNow(iso, label); } finally { checkingRef.current = false; }
  };
  const tryScheduleNow = async (iso: string, label: string) => {
    if (!p.onSchedule) return;
    const text = (p.bodyRef.current?.innerText ?? '').trim();
    if (!hasTo && !p.moreTo.trim()) { p.notify?.('Add at least one recipient'); return; }
    { const bad = badRecipient(); if (bad) { p.notify?.(`“${bad}” isn’t a complete email address — fix or remove it`); return; } }
    if (!p.subjectReadOnly && !p.subject.trim()) { p.notify?.('Add a subject first'); subjRef.current?.focus(); return; }
    if (!text) { p.notify?.('Write a message first'); p.bodyRef.current?.focus(); return; }
    if (!(await clearOfRepeat('Schedule anyway'))) return;
    if (holdRef.current) return;
    saveNow();
    firing.current = true;
    try {
      await settleDraft();
      if (holdRef.current) return;
      const keep = okRepeat.current;
      const res = await p.onSchedule(iso, label, { confirmRepeat: keep, draft: draftNow() });
      if (res && res.draft) await refused(res.draft, () => p.onSchedule!(iso, label, { confirmRepeat: keep, draft: draftNow() }));
    } finally {
      okRepeat.current = undefined;
      const el = p.bodyRef.current;
      firing.current = false;
      if (!el || !(el.innerText ?? '').trim()) clearDraft('sent'); else saveNow();
    }
  };
  const schedPresets = (): Array<[string, string, string]> => {
    const today = chicagoToday();
    const plus = (n: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const monday = plus(((8 - dow) % 7) || 7);
    const fmt = (ymd: string, hm: string) => new Date(chicagoLocalToUTC(ymd, hm)).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return ([[plus(1), '08:00', 'Tomorrow morning'], [plus(1), '13:00', 'Tomorrow afternoon'], [monday, '08:00', 'Monday morning']] as const).map(([ymd, hm, name]) => [name, chicagoLocalToUTC(ymd, hm), fmt(ymd, hm)]);
  };

  const discard = async () => {
    const typed = (p.bodyRef.current?.innerText ?? '').trim().length > 0 || attachCount > 0 || (!p.subjectReadOnly && p.subject.trim().length > 0);
    if (typed && !(await confirmDialog('Discard this draft?', { confirmLabel: 'Discard', danger: true }))) return;
    clearDraft();
    p.onDiscard();
  };
  // The ✕ keeps your draft (like Gmail) — Discard is the one that throws it away.
  const closeKeepingDraft = () => { saveNow(); p.onDiscard(); };
  // Prep now, send later (Zack, 2026-10-28): put it in Saved drafts on purpose and close. Attachments aren't stored.
  const saveForLater = () => {
    if (!(p.bodyRef.current?.innerText ?? '').trim()) { p.notify?.('Write the email first — empty drafts aren’t kept.'); return; }
    saveNow();
    p.notify?.(attachCount ? 'Saved to Drafts. Attachments aren’t kept — add them again when you send.' : 'Saved to Drafts — open it from this card or the Drafts page to send.');
    p.onDiscard();
  };

  const fill = (t: string, html: boolean) => {
    const name = p.mergeName?.trim() || 'there';
    const prop = p.mergeProperty?.trim() || 'the property';
    return t.replace(/\{first_name\}/g, () => (html ? esc(name) : name)).replace(/\{property\}/g, () => (html ? esc(prop) : prop));
  };
  const applyTpl = (t: Tpl) => {
    const body = p.bodyRef.current;
    if (!body) return;
    if (!p.subjectReadOnly && !p.subject.trim()) p.setSubject(fill(t.subject, false));
    body.focus();
    const html = t.by ? sanitizeHtml(fill(t.body, true)) : fill(t.body, true); // a teammate's template is cleaned before it goes in
    if (!(body.innerText ?? '').trim()) body.innerHTML = html;
    else document.execCommand('insertHTML', false, '<br><br>' + html);
    setShowTpl(false);
    syncMirror();
    scheduleSave();
  };
  const saveCurrent = () => {
    const bodyHtml = (p.bodyRef.current?.innerHTML ?? '').trim();
    if (!(p.bodyRef.current?.innerText ?? '').trim()) { window.alert('Write the email first, then save it as a template.'); return; }
    const name = window.prompt('Name this template', p.subject.trim() || 'My template');
    if (!name) return;
    const nm = name.trim();
    const local = { name: nm, subject: p.subject, body: bodyHtml };
    void (async () => {
      try {
        const r = await fetch('/api/crm/email-snippets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nm, subject: p.subject, body_html: bodyHtml }) });
        if (!r.ok) throw new Error(String(r.status));
        const s0 = (await r.json()).snippets[0] as { id: string; shared: boolean };
        setMine(prev => [...prev.filter(m => m.name !== nm), { ...local, id: s0.id, shared: s0.shared }]);
        p.notify?.('Template saved — it will be on your phone too');
      } catch { const next = [...mine.filter(m => m.name !== nm), local]; setMine(next); saveMine(next); p.notify?.('Saved on this device only (could not reach the server)'); }
    })();
  };
  const toggleShare = async (t: Tpl) => {
    if (!t.id) return;
    const on = !t.shared;
    setMine(prev => prev.map(m => (m.id === t.id ? { ...m, shared: on } : m)));
    const r = await fetch('/api/crm/email-snippets', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, shared: on }) }).catch(() => null);
    if (!r || !r.ok) { setMine(prev => prev.map(m => (m.id === t.id ? { ...m, shared: !on } : m))); p.notify?.('Could not change sharing — try again'); }
    else p.notify?.(on ? `“${t.name}” is now shared with your team` : `“${t.name}” is private again`);
  };

  // The server can only take a request of about 4.5 MB, and files travel inside it as base64 (a third bigger), so about 3.2 MB of
  // files in total. Phone photos are bigger than that, so pictures are shrunk to a normal size first; anything else that would
  // push the message over is refused HERE with a reason, instead of failing at Send with a bare "413".
  const attachRoom = useRef(0); attachRoom.current = UPLOAD_BUDGET - p.attachments.reduce((n, f) => n + f.size, 0);
  const uploadBig = async (file: File): Promise<boolean> => {
    p.notify?.(`Uploading “${file.name}” (${(file.size / 1048576).toFixed(1)} MB)…`);
    try {
      const r = await fetch('/api/crm/attach-upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: file.name, size: file.size }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.uploadUrl) { p.notify?.(j.error ?? `Couldn’t upload “${file.name}” — try again.`); return false; }
      const put = await fetch(j.uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      if (!put.ok) { p.notify?.(`Couldn’t upload “${file.name}” — try again.`); return false; }
      p.crmFiles!.setItems(prev => [...prev, { kind: 'upload', id: j.path as string, name: (j.name as string) || file.name, size: file.size, type: file.type || 'application/octet-stream', sub: 'Uploaded from this device' }]);
      p.notify?.(`“${file.name}” is attached.`);
      return true;
    } catch { p.notify?.(`Couldn’t upload “${file.name}” — check your connection and try again.`); return false; }
  };
  const addFiles = async (incoming: File[]) => {
    const taken: File[] = []; let room = attachRoom.current;
    let used = p.attachments.reduce((n, f) => n + f.size, 0) + (p.crmFiles?.items ?? []).reduce((n, f) => n + (f.size ?? 0), 0);
    for (const f of incoming) {
      const small = await shrinkImage(f);
      if (used + small.size > EMAIL_TOTAL_MAX) { p.notify?.(`Adding “${f.name}” (${(small.size / 1048576).toFixed(1)} MB) would put this email over 18 MB of attachments, which mail servers won’t deliver. Send it in a second email or share a link.`); continue; }
      used += small.size;
      // Files from this computer go to storage right away and ride along by reference, so a saved draft keeps them
      // (a File held only in the browser is lost the moment the draft is closed). Falls back to the in-browser copy if the upload fails.
      if (p.crmFiles && small.size <= BIG_FILE_MAX && await uploadBig(small)) continue;
      if (small.size > room) {
        // Too big to travel inside the Send request: put it in storage straight from the browser and attach it by reference.
        if (small.size > BIG_FILE_MAX || !p.crmFiles) p.notify?.(small.size > BIG_FILE_MAX ? `“${f.name}” is ${(f.size / 1048576).toFixed(1)} MB — files over 15 MB are too large to email. Share a link instead.` : `“${f.name}” is ${(f.size / 1048576).toFixed(1)} MB — attach it from Deal docs, or send it from Gmail.`);
        continue;
      }
      room -= small.size; taken.push(small);
    }
    if (taken.length) p.setAttachments(prev => [...prev, ...taken]);
  };
  const busy = count !== null;

  const frame: React.CSSProperties = dock
    ? { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: 'var(--k-fff)', position: 'relative' }
    : p.isMobile
      // A phone: the card composer is a full-screen sheet (it used to squeeze into the ~380px under the contact card's pinned header).
      ? { position: 'fixed', inset: 0, zIndex: 1250, display: 'flex', flexDirection: 'column', background: 'var(--k-fff)', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top)', margin: 0 }
      : { marginBottom: 14, border: '1px solid var(--k-e5e7eb)', borderRadius: 12, background: 'var(--k-fff)', boxShadow: '0 4px 18px rgba(0,0,0,.07)', overflow: 'hidden', position: 'relative' };

  const removeAttachment = (key: string) => {
    if (key.startsWith('local:')) p.setAttachments(prev => prev.filter((f, i) => `local:${i}:${f.name}:${f.size}` !== key));
    else p.crmFiles?.setItems(prev => prev.filter(x => `${x.kind}:${x.id}` !== key));
  };

  return (
    <div
      onKeyDown={e => {
        const mod = e.metaKey || e.ctrlKey;
        if (e.key === 'Enter' && mod) { e.preventDefault(); void trySend('key'); return; }
        // Desktop shortcuts, live only while this composer has focus: ⌘/Ctrl+Shift+A attach · F formatting row · L send-later menu.
        if (mod && e.shiftKey && !p.isMobile) {
          const k = e.key.toLowerCase();
          if (k === 'a') { e.preventDefault(); attachRef.current?.click(); }
          else if (k === 'f') { e.preventDefault(); toggleMore(); }
          else if (k === 'l' && (p.onSchedule || p.draftKey)) { e.preventDefault(); setSchedOpen(v => !v); }
        }
      }}
      onDragEnter={e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth.current++; setDragging(true); } }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); }}
      onDragOver={e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); }}
      onDrop={e => { if (e.dataTransfer?.files?.length) { e.preventDefault(); addFiles(Array.from(e.dataTransfer.files)); } dragDepth.current = 0; setDragging(false); }}
      style={frame}>
      {dragging && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 5, background: 'rgba(201,146,44,.12)', border: '2px dashed #c9922c', borderRadius: dock ? 0 : 12, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#92400e', fontWeight: 700, fontSize: 15, pointerEvents: 'none' }}>
          Drop files to attach
        </div>
      )}

      {/* Header (the dock supplies its own title bar) */}
      {!dock && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px 4px 14px', background: 'var(--k-f9fafb)', borderBottom: '1px solid var(--k-e5e7eb)', ...(p.isMobile ? { position: 'sticky', top: 0, zIndex: 3, minHeight: 52 } : {}) }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--k-111)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.title}</span>
          <button type="button" onClick={closeKeepingDraft} aria-label="Close (keeps your draft)" title="Close — your draft is kept" style={tb({ fontSize: 18, color: 'var(--k-6b7280)' })}>✕</button>
        </div>
      )}

      {/* Everything except the send bar freezes while the undo countdown runs, and while a note about the draft (changed somewhere else, already sent) waits for its answer */}
      <div inert={busy || !!hold} style={dock ? { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflowY: 'auto', opacity: busy ? 0.55 : hold ? 0.7 : 1 } : { opacity: busy ? 0.55 : hold ? 0.7 : 1 }}>
        {p.replyingTo && (
          <div style={{ padding: '7px 14px', background: 'var(--k-eff6ff)', borderBottom: '1px solid var(--k-bfdbfe)', fontSize: 12, color: 'var(--k-1d4ed8)' }}>
            ↩ Replying to “{p.replyingTo}” — stays in the same Gmail thread
          </div>
        )}

        {/* To */}
        <div style={ROW}>
          <span style={LABEL}>To</span>
          <AddressField value={toValue} onChange={changeTo} placeholder="Recipients" label="To" autoFocus={dock && !hasTo} suggest={p.suggest} nameFor={p.nameFor} reorder chipFor={chipFor} />
          {(!showCc || (!showBcc && p.setBcc)) && (
            <span style={{ display: 'flex', flexShrink: 0, marginTop: 4 }}>
              {!showCc && <button type="button" onClick={() => setShowCc(true)} style={tb({ color: '#c9922c', fontWeight: 700, fontSize: 13 })}>Cc</button>}
              {!showBcc && p.setBcc && <button type="button" onClick={() => setShowBcc(true)} style={tb({ color: '#c9922c', fontWeight: 700, fontSize: 13 })}>Bcc</button>}
            </span>
          )}
        </div>
        {showCc && (
          <div style={ROW}>
            <span style={LABEL}>Cc</span>
            <AddressField value={p.cc} onChange={p.setCc} placeholder="Cc…" label="Cc" autoFocus={!p.cc.trim()} suggest={p.suggest} nameFor={p.nameFor} />
          </div>
        )}
        {showBcc && p.setBcc && (
          <div style={ROW}>
            <span style={LABEL}>Bcc</span>
            <AddressField value={bcc} onChange={p.setBcc} placeholder="Bcc — hidden from everyone else" label="Bcc" autoFocus={!bcc.trim()} suggest={p.suggest} nameFor={p.nameFor} />
          </div>
        )}
        {(() => {
          // This contact's other addresses, one tap to add. One that was taken off comes back here.
          const have = new Set([to, ...splitAddrs(p.moreTo), ...splitAddrs(p.cc), ...splitAddrs(p.bcc ?? '')].map(x => x.toLowerCase()));
          const rest = (p.choices ?? []).filter(a => !have.has(a.toLowerCase()));
          if (!rest.length) return null;
          return (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: p.isMobile ? '6px 12px' : '6px 12px 6px 70px', borderBottom: '1px solid var(--k-f3f4f6)', fontSize: 12, color: 'var(--k-6b7280)' }}>
              <span>Their emails:</span>
              {rest.map(a => (
                <button key={a} type="button" title={`Add ${a} to To`} onClick={() => changeTo([toValue.trim().replace(/[,;]+$/, ''), a].filter(Boolean).join(', '))}
                  style={{ ...CHIP, padding: '3px 10px', cursor: 'pointer', minHeight: p.isMobile ? 36 : undefined, overflowWrap: 'anywhere', textAlign: 'left' }}>＋ {a}</button>
              ))}
            </div>
          );
        })()}
        {(() => {
          const have = new Set([to, ...splitAddrs(p.moreTo), ...splitAddrs(p.cc), ...splitAddrs(p.bcc ?? '')].map(x => x.toLowerCase()));
          const rest = (p.quickAdd ?? []).filter(q => !have.has(q.email.toLowerCase()) && !p.choices?.some(c => c.toLowerCase() === q.email.toLowerCase()));
          if (!rest.length) return null;
          return (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: '6px 12px 6px 70px', borderBottom: '1px solid var(--k-f3f4f6)', fontSize: 12, color: 'var(--k-6b7280)' }}>
              <span>On this deal:</span>
              {rest.map(q => (
                <button key={q.email} type="button" title={q.email} onClick={() => p.setMoreTo([p.moreTo.trim().replace(/[,;]+$/, ''), q.email].filter(Boolean).join(', '))}
                  style={{ ...CHIP, cursor: 'pointer', minHeight: p.isMobile ? 32 : undefined }}>＋ {q.name}</button>
              ))}
            </div>
          );
        })()}
        {p.autoCcLabel && (
          <div style={{ padding: '6px 12px 6px 70px', fontSize: 12, color: 'var(--k-92400e)', background: 'var(--k-fef9f0)', borderBottom: '1px solid var(--k-f3f4f6)' }}>
            Also copied to tagged agents: {p.autoCcLabel}
          </div>
        )}

        {/* Subject */}
        <div style={ROW}>
          <span style={LABEL}>Subject</span>
          {p.subjectReadOnly ? (
            <span style={{ flex: 1, minWidth: 0, padding: '11px 0', fontSize: 14, fontWeight: 600, color: 'var(--k-374151)' }}>{p.subject}</span>
          ) : (
            <input ref={subjRef} value={p.subject} onChange={e => p.setSubject(e.target.value)} placeholder="Subject" aria-label="Subject" spellCheck
              style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', fontSize: 15, fontWeight: 600, color: 'var(--k-111)', fontFamily: "'DM Sans',sans-serif", padding: '10px 2px' }} />
          )}
        </div>

        {hasExtras && bcc.trim().length === 0 && (
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, color: 'var(--k-6b7280)', padding: '8px 14px', borderBottom: '1px solid var(--k-f3f4f6)', cursor: 'pointer' }}>
            <input type="checkbox" checked={p.individual} onChange={e => p.setIndividual(e.target.checked)} style={{ marginTop: 2 }} />
            <span><strong style={{ color: 'var(--k-374151)' }}>See who opens it.</strong> {p.individual
              ? 'Everyone gets their own copy; replies still go to the whole group.'
              : 'One shared email — opens can’t be tied to one person.'}</span>
          </label>
        )}

        {/* Toolbar */}
        <EmailToolbar bodyRef={p.bodyRef} isMobile={p.isMobile}
          showTpl={showTpl} onToggleTpl={() => setShowTpl(v => !v)} showMore={showMore} onToggleMore={toggleMore} slot={p.isMobile ? null : slotEl}
          onDealDocs={p.crmFiles ? () => setPickerOpen(true) : undefined} onAttach={() => attachRef.current?.click()} attachCount={attachCount}
          onChange={() => { syncMirror(); scheduleSave(); }} />
        <input ref={attachRef} type="file" multiple style={{ display: 'none' }}
          onChange={e => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        {showTpl && (
          <div style={{ padding: '8px 10px', background: 'var(--k-f9fafb)', borderBottom: '1px solid var(--k-f3f4f6)' }}>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--k-9ca3af)', marginBottom: 6 }}>Start from a template</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {STARTERS.map(t => (
                <button key={t.name} type="button" onClick={() => applyTpl(t)}
                  style={{ padding: '0 12px', height: p.isMobile ? 44 : 32, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 16, fontSize: 13, color: 'var(--k-374151)', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{t.name}</button>
              ))}
            </div>
            {mine.length > 0 && (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--k-9ca3af)', margin: '10px 0 6px' }}>Mine</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {mine.map(t => (
                    <span key={t.name} style={{ display: 'inline-flex', alignItems: 'center', background: 'var(--k-fdf6e8)', border: '1px solid var(--k-fde68a)', borderRadius: 16 }}>
                      <button type="button" onClick={() => applyTpl(t)} style={{ padding: '0 6px 0 12px', height: p.isMobile ? 44 : 32, background: 'none', border: 'none', fontSize: 13, color: 'var(--k-92400e)', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{t.name}</button>
                      {t.id && <button type="button" aria-label={t.shared ? `Stop sharing ${t.name}` : `Share ${t.name} with the team`} title={t.shared ? 'Shared with your team — click to make private' : 'Share with your team'} onClick={() => void toggleShare(t)}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, padding: '0 4px', minWidth: 0, opacity: t.shared ? 1 : 0.35 }}>👥</button>}
                      <button type="button" aria-label={`Delete template ${t.name}`} onClick={async () => { if (!(await confirmDialog(`Delete template “${t.name}”?`, { confirmLabel: 'Delete', danger: true }))) return; const next = mine.filter(m => m.name !== t.name); setMine(next); if (t.id) void fetch(`/api/crm/email-snippets?id=${encodeURIComponent(t.id)}`, { method: 'DELETE' }); else saveMine(next); }}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--k-9ca3af)', fontSize: 15, padding: '0 10px 0 2px', minWidth: 0 }}>×</button>
                    </span>
                  ))}
                </div>
              </>
            )}
            {team.length > 0 && (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--k-9ca3af)', margin: '10px 0 6px' }}>From your team</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {team.map(t => (
                    <button key={t.id} type="button" onClick={() => applyTpl(t)} title={`Shared by ${t.by}`}
                      style={{ padding: '0 12px', height: p.isMobile ? 44 : 32, background: 'var(--k-fff)', border: '1px dashed var(--k-d1d5db)', borderRadius: 16, fontSize: 13, color: 'var(--k-374151)', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>{t.name} <span style={{ color: 'var(--k-9ca3af)', fontSize: 11.5 }}>· {t.by}</span></button>
                  ))}
                </div>
              </>
            )}
            <button type="button" onClick={saveCurrent} style={{ marginTop: 10, background: 'none', border: 'none', cursor: 'pointer', color: '#c9922c', fontSize: 12, fontWeight: 700, padding: '6px 0', fontFamily: "'DM Sans',sans-serif" }}>＋ Save what I’ve written as a template</button>
          </div>
        )}
        {showMore && (
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, padding: '4px 8px', background: 'var(--k-f9fafb)', borderBottom: '1px solid var(--k-f3f4f6)' }}>
            <select aria-label="Font family" defaultValue="Arial" onChange={e => cmd('fontName', e.target.value)} style={{ height: p.isMobile ? 40 : 30, border: '1px solid var(--k-e5e7eb)', borderRadius: 6, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, padding: '0 6px' }}>
              {['Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS'].map(f => <option key={f} value={f}>{f}</option>)}
            </select>
            <select aria-label="Font size" defaultValue="3" onChange={e => cmd('fontSize', e.target.value)} style={{ height: p.isMobile ? 40 : 30, border: '1px solid var(--k-e5e7eb)', borderRadius: 6, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, padding: '0 6px' }}>
              {[['1', '8'], ['2', '10'], ['3', '12'], ['4', '14'], ['5', '18'], ['6', '24'], ['7', '36']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <label title="Text color" aria-label="Text color" style={{ ...tb({ position: 'relative', flexDirection: 'column', gap: 0 }) }}>
              <span style={{ fontWeight: 800, fontSize: 14, lineHeight: 1 }}>A</span>
              <span style={{ display: 'block', height: 3, width: 14, background: '#c9922c', borderRadius: 1, marginTop: 1 }} />
              <input type="color" defaultValue="#000000" onChange={e => cmd('foreColor', e.target.value)} style={{ position: 'absolute', inset: 0, opacity: 0, width: '100%', height: '100%', cursor: 'pointer' }} />
            </label>
            {sep}
            <button type="button" onMouseDown={e => { e.preventDefault(); cmd('justifyLeft'); }} aria-label="Align left" title="Align left" style={tb()}><svg width="14" height="11" viewBox="0 0 14 11" fill="currentColor"><rect x="0" y="0" width="14" height="2" rx="1"/><rect x="0" y="4.5" width="9" height="2" rx="1"/><rect x="0" y="9" width="12" height="2" rx="1"/></svg></button>
            <button type="button" onMouseDown={e => { e.preventDefault(); cmd('justifyCenter'); }} aria-label="Align center" title="Align center" style={tb()}><svg width="14" height="11" viewBox="0 0 14 11" fill="currentColor"><rect x="0" y="0" width="14" height="2" rx="1"/><rect x="2.5" y="4.5" width="9" height="2" rx="1"/><rect x="1" y="9" width="12" height="2" rx="1"/></svg></button>
            <button type="button" onMouseDown={e => { e.preventDefault(); cmd('justifyRight'); }} aria-label="Align right" title="Align right" style={tb()}><svg width="14" height="11" viewBox="0 0 14 11" fill="currentColor"><rect x="0" y="0" width="14" height="2" rx="1"/><rect x="5" y="4.5" width="9" height="2" rx="1"/><rect x="2" y="9" width="12" height="2" rx="1"/></svg></button>
            {sep}
            <button type="button" onMouseDown={e => { e.preventDefault(); cmd('outdent'); }} aria-label="Outdent" title="Outdent" style={tb({ fontSize: 13 })}>⇤</button>
            <button type="button" onMouseDown={e => { e.preventDefault(); cmd('indent'); }} aria-label="Indent" title="Indent" style={tb({ fontSize: 13 })}>⇥</button>
          </div>
        )}

        {/* Body. The app's global reset strips paragraph spacing, list bullets and quote styling, so an email with paragraphs or a
            list ran together as one crammed block in the editor (the recipient's Gmail showed it fine). Restore normal email typography here. */}
        <style>{'.crm-email-body p{margin:0 0 .85em}.crm-email-body ul{list-style:disc;margin:0 0 .85em;padding-left:1.6em}.crm-email-body ol{list-style:decimal;margin:0 0 .85em;padding-left:1.6em}.crm-email-body li{margin:0 0 .3em}.crm-email-body blockquote{margin:.6em 0 .6em .8ex;padding-left:1.2ex;border-left:2px solid var(--k-d1d5db,#d1d5db);color:var(--k-6b7280,#6b7280)}.crm-email-body h1,.crm-email-body h2,.crm-email-body h3{margin:0 0 .6em;font-weight:700}.crm-email-body a{color:var(--k-1d4ed8,#1d4ed8);text-decoration:underline}.crm-email-body>:last-child{margin-bottom:0}'}</style>
        <div
          ref={p.bodyRef}
          className="crm-email-body"
          contentEditable
          spellCheck
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Email body"
          data-placeholder="Write your message…"
          onInput={() => { syncMirror(); scheduleSave(); }}
          onPaste={e => {
            // Pasted screenshots / files become attachments instead of vanishing.
            const files = Array.from(e.clipboardData?.files ?? []);
            if (files.length) { e.preventDefault(); addFiles(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-image-${Date.now()}-${i}.${(f.type.split('/')[1] || 'png')}`, { type: f.type })))); }
          }}
          style={dock
            ? { flex: 1, minHeight: p.isMobile ? 160 : 220, overflowY: 'auto', padding: '12px 14px', fontSize: 15, fontFamily: 'Arial, sans-serif', lineHeight: 1.6, outline: 'none', color: 'var(--k-111)' }
            : { minHeight: p.isMobile ? 200 : 190, maxHeight: p.isMobile ? '45vh' : 360, overflowY: 'auto', padding: '12px 14px', fontSize: 15, fontFamily: 'Arial, sans-serif', lineHeight: 1.6, outline: 'none', color: 'var(--k-111)' }}
        />

        <ProofreadBar bodyRef={p.bodyRef} subject={p.subject} setSubject={p.subjectReadOnly ? undefined : p.setSubject} isMobile={p.isMobile}
          onChange={() => { syncMirror(); scheduleSave(); }} />

        {!dock && <AttachmentCards isMobile={p.isMobile} items={previewItems} onRemove={removeAttachment} />}
        {pickerOpen && p.crmFiles && (
          <CrmAttachPicker ctx={p.crmFiles.ctx} chosen={p.crmFiles.items} isMobile={p.isMobile} onClose={() => setPickerOpen(false)}
            onAdd={items => p.crmFiles!.setItems(prev => [...prev, ...items.filter(n => !prev.some(x => x.kind === n.kind && x.id === n.id))])} />
        )}

        {/* Signature — shown in the message the way Gmail shows it, so what you see is what goes out */}
        {p.signature && (
          <div style={{ padding: '0 14px 8px' }}>
            <div style={{ borderTop: '1px dashed var(--k-e5e7eb)', paddingTop: 6, display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--k-6b7280)', fontFamily: "'DM Sans',sans-serif" }}>
              <span style={{ flex: 1, minWidth: 0 }}>{p.isMobile ? '✍ Gmail signature added on send' : '✍ Your Gmail signature is added automatically when you send'}</span>
              <button type="button" onClick={() => setSigOpen(o => !o)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--k-9ca3af)', fontSize: 11.5, fontWeight: 600, padding: 0, minWidth: 0, minHeight: 0, fontFamily: "'DM Sans',sans-serif", textDecoration: 'underline' }}>{sigOpen ? 'Hide signature' : 'Preview signature'}</button>
            </div>
            {sigOpen && (
              <>
                <div style={{ paddingTop: 6, fontSize: 13, color: 'var(--k-374151)', lineHeight: 1.5, maxHeight: 220, overflowY: 'auto' }}
                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(p.signature) }} />
                <button type="button" onClick={p.onSyncSignature}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--k-9ca3af)', fontSize: 11.5, fontWeight: 600, padding: '6px 0 0', fontFamily: "'DM Sans',sans-serif" }}>↻ Re-sync signature from Gmail</button>
              </>
            )}
          </div>
        )}
      </div>

      {/* In the docked window the files sit outside the scrolling message, by name, so what is attached is always in view above Send. */}
      {dock && previewItems.length > 0 && (
        <div aria-label="Attached files" inert={busy || !!hold} style={{ flexShrink: 0, maxHeight: p.isMobile ? '18vh' : 108, overflowY: 'auto', display: 'flex', flexWrap: 'wrap', gap: 6, padding: '8px 12px', background: 'var(--k-fff)', borderTop: '1px solid var(--k-e5e7eb)' }}>
          {previewItems.map(f => (
            <span key={f.key} title={f.name} style={{ ...CHIP, maxWidth: '100%' }}>
              <span aria-hidden>📎</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
              <button type="button" aria-label={`Remove ${f.name}`} onClick={() => removeAttachment(f.key)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--k-6b7280)', fontSize: 15, padding: '0 2px', minWidth: 0, minHeight: 0 }}>×</button>
            </span>
          ))}
        </div>
      )}

      {/* Send bar — sticks to the bottom; becomes the Undo bar for a few seconds after Send */}
      {p.setFollowUp && !busy && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', background: 'var(--k-fff)', borderTop: '1px solid var(--k-f3f4f6)', fontSize: 13, color: 'var(--k-6b7280)' }}>
          <span aria-hidden>🔔</span>
          <label htmlFor="email-followup" style={{ whiteSpace: 'nowrap' }}>Remind me if no reply</label>
          <select id="email-followup" value={p.followUp ?? 0} onChange={e => { const d = Number(e.target.value); saveFollowUp(d); p.setFollowUp?.(d); }}
            style={{ height: p.isMobile ? 40 : 30, border: '1px solid var(--k-d1d5db)', borderRadius: 8, background: 'var(--k-fff)', color: 'var(--k-374151)', fontSize: 13, padding: '0 8px', fontFamily: "'DM Sans',sans-serif" }}>
            {FOLLOW_UP_CHOICES.map(c => <option key={c.days} value={c.days}>{c.label}</option>)}
          </select>
          {p.isMobile && (draftNote || peers.length > 0) && <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--k-9ca3af)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{peers.length > 0 ? `${ALSO_OPEN}${draftNote ? ' · ' : ''}` : ''}{draftNote}</span>}
        </div>
      )}
      <div style={{ position: dock ? 'relative' : 'sticky', bottom: dock ? 0 : 'var(--kb, 0px)', display: 'flex', alignItems: 'center', gap: p.isMobile || hold ? '8px 10px' : 10, ...(p.isMobile ? { flexWrap: 'wrap' as const, ...(dock ? {} : { marginTop: 'auto', zIndex: 3 }) } : hold ? { flexWrap: 'wrap' as const } : {}), padding: p.isMobile ? '10px 12px calc(10px + env(safe-area-inset-bottom))' : '10px 12px', background: 'var(--k-fff)', borderTop: '1px solid var(--k-e5e7eb)' }}>
        {hold && !busy && (
          <div role="alert" data-draft-hold={hold.kind} style={{ flex: '1 1 100%', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '10px 12px', background: 'var(--k-fffbeb)', border: '1px solid var(--k-fde68a)', borderRadius: 10, fontSize: 13.5, lineHeight: 1.45, color: 'var(--k-92400e)', fontFamily: "'DM Sans',sans-serif" }}>
            <span style={{ flex: '1 1 240px', minWidth: 0, fontWeight: 600 }}>{holdText(hold)}</span>
            <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', ...(p.isMobile ? { flex: '1 1 100%' } : {}) }}>
              {hold.kind === 'changed' ? (
                <>
                  <button type="button" disabled={answering} onClick={() => void answer('theirs')} style={holdBtn(true, p.isMobile)}>Load that version</button>
                  <button type="button" disabled={answering} onClick={() => void answer('mine')} style={holdBtn(false, p.isMobile)}>Keep mine</button>
                </>
              ) : (
                <>
                  <button type="button" onClick={dropCopy} style={holdBtn(true, p.isMobile)}>Discard this copy</button>
                  <button type="button" onClick={keepAsNew} style={holdBtn(false, p.isMobile)}>Keep as a new draft</button>
                </>
              )}
            </span>
          </div>
        )}
        {busy ? (
          <>
            <div style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600, color: 'var(--k-374151)' }} role="status" aria-live="polite">Sending in {count}…</div>
            <button ref={undoRef} type="button" onClick={() => setCount(null)}
              style={{ height: p.isMobile ? 48 : 40, padding: '0 22px', background: 'var(--k-111)', color: '#fff', border: 'none', borderRadius: 10, fontSize: 15, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
              Undo
            </button>
          </>
        ) : (
          <>
            <>
                {p.isMobile && p.crmFiles && (
                  <button type="button" onClick={() => setPickerOpen(true)} aria-label="Attach from the deal" title="Attach a document from this deal"
                    style={{ width: 48, height: 48, flexShrink: 0, background: 'var(--k-f3f4f6)', border: 'none', borderRadius: 12, fontSize: 18, cursor: 'pointer' }}>📁</button>
                )}
                {p.isMobile && (
                  <button type="button" onClick={() => attachRef.current?.click()} aria-label="Attach files" title="Attach files"
                    style={{ width: 48, height: 48, flexShrink: 0, background: 'var(--k-f3f4f6)', border: 'none', borderRadius: 12, fontSize: 18, cursor: 'pointer' }}>📎</button>
                )}
                <div style={{ position: 'relative', display: 'inline-flex', flexShrink: p.isMobile ? 1 : 0, flex: p.isMobile ? '1 1 auto' : undefined, minWidth: 0 }}>
                  <button type="button" onClick={() => void trySend('click')} disabled={p.sending || checking || !!hold} title={hold ? 'Answer the note above first' : 'Send (⌘/Ctrl+Enter)'}
                    style={{ minWidth: p.isMobile ? 0 : 92, flex: p.isMobile ? 1 : undefined, height: p.isMobile ? 48 : 40, padding: '0 20px 0 22px', background: '#c9922c', color: '#fff', border: 'none', borderRadius: p.onSchedule ? (p.isMobile ? '24px 0 0 24px' : '20px 0 0 20px') : (p.isMobile ? 24 : 20), fontSize: 15, fontWeight: 700, cursor: p.sending || hold ? 'default' : 'pointer', opacity: hold ? 0.45 : p.sending ? 0.7 : 1, fontFamily: "'DM Sans',sans-serif" }}>
                    {p.sending ? 'Sending…' : checking ? 'Checking…' : (p.sendLabel ?? 'Send')}
                  </button>
                  {(p.onSchedule || p.draftKey) && (
                    <button type="button" onClick={() => setSchedOpen(v => !v)} disabled={!!hold} aria-haspopup="menu" aria-expanded={schedOpen} aria-label="More send options" title="Send later · Save draft (⌘/Ctrl+Shift+L)"
                      style={{ opacity: hold ? 0.45 : 1, width: p.isMobile ? 44 : 34, height: p.isMobile ? 48 : 40, background: '#c9922c', color: '#fff', border: 'none', borderLeft: '1px solid rgba(255,255,255,.4)', borderRadius: p.isMobile ? '0 24px 24px 0' : '0 20px 20px 0', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>▾</button>
                  )}
                  {schedOpen && (
                    <>
                      <div onClick={() => setSchedOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
                      <div role="menu" style={{ position: 'absolute', left: 0, bottom: 'calc(100% + 8px)', zIndex: 41, width: 270, background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 12, boxShadow: '0 8px 28px rgba(0,0,0,.2)', overflow: 'hidden' }}>
                        {p.onSchedule && (
                          <div style={{ display: 'flex', gap: 6, padding: '10px 10px 8px', flexWrap: 'wrap', borderBottom: '1px solid var(--k-f0f0f0)' }}>
                            {schedPresets().map(([name, iso, label]) => (
                              <button key={`chip-${name}`} type="button" title={`${name} — ${label}`} onClick={() => void trySchedule(iso, label)}
                                style={{ padding: '5px 10px', border: '1px solid var(--k-d1d5db)', borderRadius: 14, background: 'var(--k-f9fafb)', color: 'var(--k-374151)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif", whiteSpace: 'nowrap', minHeight: 0, minWidth: 0 }}>{name.replace('Tomorrow ', 'Tmrw ').replace(' morning', ' 8am').replace(' afternoon', ' 1pm')}</button>
                            ))}
                          </div>
                        )}
                        {p.draftKey && (
                          <button role="menuitem" type="button" onClick={() => { setSchedOpen(false); saveForLater(); }}
                            style={{ display: 'block', width: '100%', padding: '10px 12px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left', fontSize: 14, fontWeight: 600, color: 'var(--k-111)', fontFamily: "'DM Sans',sans-serif" }}>💾 Save draft<span style={{ display: 'block', fontSize: 12.5, fontWeight: 400, color: 'var(--k-9ca3af)' }}>Keep it in Saved drafts to send later</span></button>
                        )}
                        {p.onSchedule && (
                          <>
                            <div style={{ padding: '8px 12px', fontSize: 10.5, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-9ca3af)', background: 'var(--k-fafafa)', borderTop: p.draftKey ? '1px solid var(--k-f0f0f0)' : undefined }}>🕐 Send later…</div>
                            {schedPresets().map(([name, iso, label]) => (
                              <button key={name} role="menuitem" type="button" onClick={() => void trySchedule(iso, label)}
                                style={{ display: 'block', width: '100%', padding: '10px 12px', border: 'none', borderTop: '1px solid var(--k-f0f0f0)', background: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: "'DM Sans',sans-serif" }}>
                                <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: 'var(--k-111)' }}>{name}</span>
                                <span style={{ display: 'block', fontSize: 12.5, color: 'var(--k-9ca3af)' }}>{label}</span>
                              </button>
                            ))}
                            <label style={{ display: 'block', padding: '10px 12px', borderTop: '1px solid var(--k-f0f0f0)', fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)' }}>
                              Pick a date and time (Central)
                              <input type="datetime-local" min={`${chicagoToday()}T00:00`} onChange={e => {
                                const v = e.target.value; if (!v) return;
                                const [d, t] = v.split('T'); const iso = chicagoLocalToUTC(d, t);
                                void trySchedule(iso, new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
                              }} style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 6, height: 34, border: '1px solid var(--k-e5e7eb)', borderRadius: 8, padding: '0 8px', fontSize: 13.5, background: 'var(--k-fff)', color: 'var(--k-111)' }} />
                            </label>
                          </>
                        )}
                      </div>
                    </>
                  )}
                </div>
                {!p.isMobile && <div ref={setSlotEl} style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }} />}
                {!p.isMobile && <span data-draft-note title={peers.length > 0 ? 'This draft is open in another window of this browser too. Whichever window saves second is asked which version to keep.' : undefined} style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--k-9ca3af)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{peers.length > 0 ? `${ALSO_OPEN} · ` : ''}{draftNote || '⌘↵ to send'}</span>}
                <button type="button" onClick={discard} aria-label="Discard draft" title="Discard draft"
                  style={{ width: p.isMobile ? 48 : 36, height: p.isMobile ? 48 : 36, flexShrink: 0, background: 'none', color: 'var(--k-6b7280)', border: 'none', borderRadius: 24, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.6 9.2c0 .5.4.8.9.8h5c.5 0 .9-.3.9-.8L12 4M6.8 6.5v5M9.2 6.5v5" /></svg>
                </button>
            </>
          </>
        )}
      </div>
    </div>
  );
}
