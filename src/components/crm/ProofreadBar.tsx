'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { applyToBody, proofText, type Fix } from '@/lib/proofread';

const PAUSE_MS = 3000;       // how long typing must stop before the message is checked
const MIN_GAP_MS = 10_000;   // never check more often than this
const MIN_CHARS = 20;        // shorter than this is not worth a check
const BACKOFF_MS = 5 * 60_000;

// Spelling and grammar under the message. It checks by itself when you open a message and a few seconds after you stop typing;
// the suggestions are listed and the writer picks which to apply. It never changes the message on its own and never sends.
export default function ProofreadBar(p: {
  bodyRef: React.RefObject<HTMLDivElement | null>;
  subject: string;
  setSubject?: (v: string) => void;   // absent when the subject cannot be edited (a reply)
  onChange: () => void;               // the message changed: save the draft
  isMobile: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [fixes, setFixes] = useState<Fix[]>([]);
  const subjectRef = useRef(p.subject); subjectRef.current = p.subject;
  const canSubject = !!p.setSubject;
  const checked = useRef('');            // what was last sent for checking (or is being)
  const inFlight = useRef(false);
  const lastRun = useRef(0);
  const pausedUntil = useRef(0);         // set after a failed automatic check
  const ignored = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);

  const read = useCallback(() => {
    const el = p.bodyRef.current;
    return { text: el ? proofText(el) : '', subject: canSubject ? subjectRef.current.trim() : '' };
  }, [p.bodyRef, canSubject]);

  const run = useCallback(async (manual: boolean) => {
    if (inFlight.current) return;
    const { text, subject } = read();
    const stamp = JSON.stringify([subject, text]);
    if (manual) { if (!text && !subject) { setNote('Write something first.'); return; } }
    else if (text.length < MIN_CHARS || stamp === checked.current || Date.now() < pausedUntil.current) return;
    inFlight.current = true; checked.current = stamp; lastRun.current = Date.now();
    setBusy(true); if (manual) setNote('');
    try {
      const res = await fetch('/api/crm/email-assist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'proofread', subject, text }) });
      const j = await res.json().catch(() => ({}));
      if (!alive.current) return;
      if (!res.ok || !Array.isArray(j.fixes)) {
        checked.current = '';
        if (manual) setNote(j.error ?? 'The check did not work. Try again.');
        else { pausedUntil.current = Date.now() + BACKOFF_MS; setNote('Automatic check paused. Press Check now to try again.'); }
        return;
      }
      pausedUntil.current = 0;
      const list = (j.fixes as Fix[]).filter(f => !ignored.current.has(`${f.where}|${f.find}|${f.replace}`));
      setFixes(list);
      setNote(list.length ? '' : j.cut ? 'No mistakes found in the first part. The rest was too long to check.' : '✓ No spelling or grammar mistakes');
    } catch {
      checked.current = '';
      if (alive.current) { if (manual) setNote('Could not reach the checker. Check your connection.'); else pausedUntil.current = Date.now() + 60_000; }
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }, [read]);

  // Check when the message opens, and again a few seconds after typing stops.
  const schedule = useCallback((delay = PAUSE_MS) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const wait = lastRun.current + MIN_GAP_MS - Date.now();
      if (wait > 0 || inFlight.current) schedule(Math.max(wait, 1500)); else void run(false);
    }, delay);
  }, [run]);
  useEffect(() => {
    schedule(1500);
    const el = p.bodyRef.current;
    const on = () => schedule();
    el?.addEventListener('input', on);
    return () => { el?.removeEventListener('input', on); };
  }, [p.bodyRef, schedule]);
  useEffect(() => { if (canSubject) schedule(); }, [p.subject, canSubject, schedule]);

  // Returns whether it could be made, so "Fix all" keeps the ones that need doing by hand.
  const make = (f: Fix, subject: { v: string }): boolean => {
    if (f.where === 'subject') {
      if (!p.setSubject || !subject.v.includes(f.find)) return false;
      subject.v = subject.v.replace(f.find, () => f.replace); p.setSubject(subject.v); return true;
    }
    return !!p.bodyRef.current && applyToBody(p.bodyRef.current, f);
  };
  const apply = (some: Fix[]) => {
    const subject = { v: p.subject };
    const failed = some.filter(f => !make(f, subject));
    p.onChange();
    setFixes(list => list.filter(f => !some.includes(f) || failed.includes(f)));
    setNote(failed.length ? 'Some could not be changed for you (the words changed or are formatted). Fix those by hand.' : '');
    checked.current = '';      // the text changed: let the next pause check it again
    schedule();
  };
  const ignoreAll = () => { fixes.forEach(f => ignored.current.add(`${f.where}|${f.find}|${f.replace}`)); setFixes([]); setNote(''); };

  const h = p.isMobile ? 44 : 30;
  const btn: React.CSSProperties = { height: h, minHeight: 0, padding: '0 12px', background: 'var(--k-fff)', border: '1px solid var(--k-d1d5db)', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--k-374151)', fontFamily: "'DM Sans',sans-serif", flexShrink: 0 };
  return (
    <div style={{ padding: '4px 14px 8px', fontFamily: "'DM Sans',sans-serif", fontSize: 13, color: 'var(--k-374151)', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => void run(true)} disabled={busy} style={btn}>{busy ? 'Checking…' : '✓ Check now'}</button>
        {fixes.length > 1 && <button type="button" onClick={() => apply(fixes)} style={{ ...btn, borderColor: '#c9922c' }}>Fix all {fixes.length}</button>}
        {fixes.length > 0 && <button type="button" onClick={ignoreAll} style={{ ...btn, border: 'none' }}>Ignore</button>}
        <span role="status" style={{ color: fixes.length ? '#92400e' : 'var(--k-6b7280)', fontWeight: fixes.length ? 600 : 400 }}>{fixes.length ? `${fixes.length} suggestion${fixes.length === 1 ? '' : 's'}` : note}</span>
      </div>
      {fixes.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, maxHeight: 180, overflowY: 'auto' }}>
          {fixes.map((f, i) => (
            <li key={`${i}:${f.find}`} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', borderTop: '1px solid var(--k-f3f4f6)' }}>
              <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                {f.where === 'subject' && <b>Subject: </b>}
                <s style={{ color: 'var(--k-9ca3af)' }}>{f.find}</s> → <b>{f.replace || '(remove)'}</b>
                {f.why && <span style={{ color: 'var(--k-9ca3af)' }}> · {f.why}</span>}
              </span>
              <button type="button" onClick={() => apply([f])} style={btn}>Fix</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
