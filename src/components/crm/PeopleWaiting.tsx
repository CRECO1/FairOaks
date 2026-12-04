'use client';
// Dashboard card: people who reached out and are still waiting on YOU — call-backs and texts together, longest wait
// first. Nothing ages out (the card it replaces looked back 90 days, so a September voicemail simply dropped off in
// December without ever being handled), and texts, which had no owner and no reminder, are routed like calls.
// The account owner also gets one line per teammate. Data: GET /api/crm/waiting (same tally as the 8 am phone alert).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { waitingLine, type WaitingCounts } from '@/lib/waiting-rules';

interface CallRow { id: string; name: string | null; number: string | null; contact_id: string | null; since: string; voicemail: boolean; summary: string | null }
interface TextRow { id: string; conversation_id: string; name: string | null; number: string | null; contact_id: string | null; since: string; body: string }
interface TeamRow extends WaitingCounts { id: string; name: string; unit?: string; oldestDays: number }
interface Data { callbacks: CallRow[]; texts: TextRow[]; team?: TeamRow[] }

const SHOW = 6;
const digits = (n: string | null) => (n ?? '').replace(/\D/g, '').slice(-10);
const pretty = (n: string | null) => { const d = digits(n); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (n ?? 'Unknown number'); };
function waited(iso: string, now: number) {
  const h = Math.floor((now - new Date(iso).getTime()) / 3600_000);
  return h < 1 ? 'under an hour' : h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

export default function PeopleWaiting({ authToken, businessUnit, isMobile, onOpenCall, onOpenQueue, onOpenTexts, onToast, onCounts }: {
  authToken?: string; businessUnit: string; isMobile: boolean;
  /** Open the Calling Log on one call. */ onOpenCall: (callId: string) => void;
  onOpenQueue: () => void;
  /** Open the Calling Log's Texts view, on the threads waiting for a reply. */ onOpenTexts: () => void;
  onToast: (m: string) => void;
  /** How many are still waiting on me, for the greeting line. Called only when a number changes. */
  onCounts?: (c: { callbacks: number; texts: number }) => void;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [done, setDone] = useState<Record<string, true>>({});   // marked done here, kept on screen with an Undo until the next refresh
  const [busy, setBusy] = useState<string | null>(null);
  const [allCalls, setAllCalls] = useState(false);
  const [allTexts, setAllTexts] = useState(false);
  const reported = useRef('');

  const load = useCallback(async () => {
    if (!authToken) return;
    try {
      const r = await fetch(`/api/crm/waiting?unit=${businessUnit}`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!r.ok) return;   // keep what is on screen: a failed refresh must not make waiting people vanish
      const j = (await r.json()) as Data;
      setData({ callbacks: j.callbacks ?? [], texts: j.texts ?? [], team: j.team });
      setDone({});
    } catch { /* same: keep the last good list */ }
  }, [authToken, businessUnit]);

  useEffect(() => {
    load();
    const tick = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 90_000);
    // A call logged anywhere in the CRM (the "How did the call go?" prompt) may have settled a call-back.
    window.addEventListener('crm:calls-changed', load);
    return () => { clearInterval(tick); window.removeEventListener('crm:calls-changed', load); };
  }, [load]);

  const calls = (data?.callbacks ?? []);
  const texts = (data?.texts ?? []);
  const openCalls = calls.filter(c => !done[`c:${c.id}`]).length;
  const openTexts = texts.filter(t => !done[`t:${t.conversation_id}`]).length;
  useEffect(() => {
    const key = `${openCalls}:${openTexts}`;
    if (!data || reported.current === key) return;
    reported.current = key;
    onCounts?.({ callbacks: openCalls, texts: openTexts });
  }, [data, openCalls, openTexts, onCounts]);

  // Done / Undo: the same "handled" switch the Calling Log uses. Nothing is deleted; the call or thread stays in the log.
  const mark = async (key: string, url: string, handled: boolean) => {
    if (!authToken || busy) return;
    setBusy(key);
    const r = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` }, body: JSON.stringify({ handled }) }).catch(() => null);
    setBusy(null);
    if (!r?.ok) { onToast(handled ? 'Could not mark it done. It stays on your list.' : 'Could not undo that. Open the Calling Log to reopen it.'); return; }
    setDone(prev => { const next = { ...prev }; if (handled) next[key] = true; else delete next[key]; return next; });
  };
  const markCall = (c: CallRow, handled: boolean) => mark(`c:${c.id}`, `/api/crm/calls?id=${encodeURIComponent(c.id)}`, handled);
  const markText = (t: TextRow, handled: boolean) => mark(`t:${t.conversation_id}`, `/api/crm/texts?conversation=${encodeURIComponent(t.conversation_id)}`, handled);

  const team = data?.team ?? [];
  if (!data || (!calls.length && !texts.length && !team.length)) return null;

  const now = Date.now();
  const h = isMobile ? 40 : 34;
  const btn: React.CSSProperties = { fontSize: 12.5, fontWeight: 700, padding: '0 14px', minHeight: h, borderRadius: 16, border: '1px solid #c9922c', background: 'var(--c-surface)', color: 'var(--k-92400e)', cursor: 'pointer', fontFamily: 'inherit', display: 'inline-flex', alignItems: 'center', textDecoration: 'none', whiteSpace: 'nowrap' };
  const gold: React.CSSProperties = { ...btn, background: '#c9922c', color: '#111' };
  const quiet: React.CSSProperties = { ...btn, background: 'transparent' };
  const title: React.CSSProperties = { fontSize: 14, color: 'var(--k-92400e)', flex: 1, minWidth: 0 };
  const rowStyle = (isDone: boolean): React.CSSProperties => ({ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13, color: 'var(--k-374151)', padding: '6px 0', borderTop: '1px solid var(--k-fde68a)', opacity: isDone ? 0.6 : 1 });
  const text: React.CSSProperties = { flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' };
  const faint: React.CSSProperties = { color: 'var(--k-6b7280)', fontSize: 12 };
  const more = (n: number, all: boolean, toggle: () => void) => n > SHOW && (
    <button type="button" style={{ ...quiet, border: 'none', padding: 0, marginTop: 4 }} onClick={toggle}>{all ? 'Show fewer' : `Show all ${n}`}</button>
  );
  const doneActions = (key: string, undo: () => void) => (
    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
      <span style={{ ...faint, fontWeight: 700 }}>Done ✓</span>
      <button type="button" style={quiet} disabled={busy === key} onClick={undo}>Undo</button>
    </span>
  );

  return (
    <>
      {(calls.length > 0 || texts.length > 0) && (
        <div data-card="people-waiting" style={{ background: 'var(--k-fef3c7)', border: '1px solid var(--k-fde68a)', borderRadius: 12, padding: '12px 14px', margin: '0 0 14px' }}>
          {calls.length > 0 && (
            <div style={{ marginBottom: texts.length ? 14 : 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                <b style={title}>📞 {openCalls} call-back{openCalls === 1 ? '' : 's'} waiting on you</b>
                <button type="button" style={btn} onClick={onOpenQueue}>Open Call Queue</button>
              </div>
              {(allCalls ? calls : calls.slice(0, SHOW)).map(c => {
                const key = `c:${c.id}`, d = digits(c.number), label = c.name || pretty(c.number);
                return (
                  <div key={c.id} style={rowStyle(!!done[key])}>
                    <span style={text}>
                      <b>{label}</b>{c.voicemail ? ' · voicemail' : ''} <span style={faint}>· waiting {waited(c.since, now)}</span>
                      {c.summary ? <span style={{ display: 'block', ...faint, fontSize: 12.5 }}>{c.summary.slice(0, 110)}{c.summary.length > 110 ? '…' : ''}</span> : null}
                    </span>
                    {done[key] ? doneActions(key, () => markCall(c, false)) : (
                      <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        {d.length === 10 && <a href={`tel:+1${d}`} data-call-id={c.id} data-name={label} data-contact-id={c.contact_id ?? undefined} style={gold}>Call</a>}
                        <button type="button" style={btn} onClick={() => onOpenCall(c.id)}>Open</button>
                        <button type="button" style={quiet} disabled={busy === key} onClick={() => markCall(c, true)}>Done</button>
                      </span>
                    )}
                  </div>
                );
              })}
              {more(calls.length, allCalls, () => setAllCalls(s => !s))}
            </div>
          )}
          {texts.length > 0 && (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                <b style={title}>💬 {openTexts} text{openTexts === 1 ? '' : 's'} waiting for a reply</b>
                <button type="button" style={btn} onClick={onOpenTexts}>Open texts</button>
              </div>
              {(allTexts ? texts : texts.slice(0, SHOW)).map(t => {
                const key = `t:${t.conversation_id}`;
                return (
                  <div key={t.conversation_id} style={rowStyle(!!done[key])}>
                    <span style={text}>
                      <b>{t.name || pretty(t.number)}</b> <span style={faint}>· waiting {waited(t.since, now)}</span>
                      {t.body ? <span style={{ display: 'block', ...faint, fontSize: 12.5 }}>“{t.body.slice(0, 110)}{t.body.length > 110 ? '…' : ''}”</span> : null}
                    </span>
                    {done[key] ? doneActions(key, () => markText(t, false)) : (
                      <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <button type="button" style={gold} onClick={onOpenTexts}>Reply</button>
                        <button type="button" style={quiet} disabled={busy === key} onClick={() => markText(t, true)}>Done</button>
                      </span>
                    )}
                  </div>
                );
              })}
              {more(texts.length, allTexts, () => setAllTexts(s => !s))}
            </div>
          )}
        </div>
      )}
      {team.length > 0 && (
        <div data-card="team-waiting" style={{ background: 'var(--c-surface)', border: '1px solid var(--c-line)', borderRadius: 12, padding: '12px 14px', margin: '0 0 14px' }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.5, textTransform: 'uppercase', color: 'var(--c-muted)', marginBottom: 6 }}>Team · what is waiting on each person <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>(only you see this)</span></div>
          {team.map(p => (
            <div key={p.id} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline', fontSize: 13, color: 'var(--c-ink)', padding: '5px 0', borderTop: '1px solid var(--c-line)' }}>
              <b style={{ flex: '0 0 auto', minWidth: 76 }}>{p.name}{p.unit && p.unit !== businessUnit ? <span style={{ fontWeight: 500, color: 'var(--c-muted)' }}> · {p.unit} workspace</span> : null}</b>
              <span style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>{waitingLine(p)}</span>
              {p.oldestDays > 0 && <span style={{ fontSize: 12, color: 'var(--c-muted)', whiteSpace: 'nowrap' }}>longest wait {p.oldestDays} day{p.oldestDays === 1 ? '' : 's'}</span>}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
