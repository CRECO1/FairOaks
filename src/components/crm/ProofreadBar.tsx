'use client';

import { useState } from 'react';
import { applyToBody, proofText, type Fix } from '@/lib/proofread';

// "Check spelling & grammar" under the message. Suggestions are listed; the writer picks which to apply. It never sends.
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

  const check = async () => {
    const el = p.bodyRef.current;
    const text = el ? proofText(el) : '';
    const subject = p.setSubject ? p.subject.trim() : '';
    if (!text && !subject) { setNote('Write something first.'); return; }
    setBusy(true); setNote(''); setFixes([]);
    try {
      const res = await fetch('/api/crm/email-assist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'proofread', subject, text }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(j.fixes)) { setNote(j.error ?? 'The check did not work. Try again.'); return; }
      setFixes(j.fixes);
      setNote(j.fixes.length ? '' : j.cut ? 'No mistakes found in the first part. The rest was too long to check.' : 'No spelling or grammar mistakes found.');
    } catch { setNote('Could not reach the checker. Check your connection.'); }
    finally { setBusy(false); }
  };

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
  };

  const h = p.isMobile ? 44 : 30;
  const btn: React.CSSProperties = { height: h, minHeight: 0, padding: '0 12px', background: 'var(--k-fff)', border: '1px solid var(--k-d1d5db)', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--k-374151)', fontFamily: "'DM Sans',sans-serif", flexShrink: 0 };
  return (
    <div style={{ padding: '4px 14px 8px', fontFamily: "'DM Sans',sans-serif", fontSize: 13, color: 'var(--k-374151)', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => void check()} disabled={busy} style={btn}>{busy ? 'Checking…' : '✓ Check spelling & grammar'}</button>
        {fixes.length > 1 && <button type="button" onClick={() => apply(fixes)} style={{ ...btn, borderColor: '#c9922c' }}>Fix all {fixes.length}</button>}
        {fixes.length > 0 && <button type="button" onClick={() => { setFixes([]); setNote(''); }} style={{ ...btn, border: 'none' }}>Ignore</button>}
        <span role="status" style={{ color: 'var(--k-6b7280)' }}>{note}</span>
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
