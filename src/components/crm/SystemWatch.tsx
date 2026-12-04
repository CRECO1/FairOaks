'use client';
// Owner-only dashboard card: shows up only when a scheduled job has failed, stopped, or produced nothing for too
// long (or part of the nightly backup failed). It is worked out when the dashboard loads, not by a scheduled job,
// so it still appears if every scheduled job — including the hourly check that sends the alerts — has stopped.
// The server enforces the owner gate (/api/crm/job-runs?group=all); this only displays.
import React, { useCallback, useEffect, useState } from 'react';

type Problem = { key: string; label: string; kind: string; sentence: string };
const SHOW = 4;

export default function SystemWatch({ authToken, isMobile = false, onOpen }: { authToken?: string; isMobile?: boolean; onOpen: () => void }) {
  const [problems, setProblems] = useState<Problem[]>([]);
  const [all, setAll] = useState(false);

  const load = useCallback(() => {
    if (!authToken) return;
    fetch('/api/crm/job-runs?group=all&brief=1', { headers: { Authorization: `Bearer ${authToken}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (j && Array.isArray(j.problems)) setProblems(j.problems); })
      .catch(() => { /* a failed check must not break the dashboard */ });
  }, [authToken]);

  useEffect(() => {
    load();
    const tick = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 10 * 60_000);
    return () => clearInterval(tick);
  }, [load]);

  if (!problems.length) return null;
  const list = all ? problems : problems.slice(0, SHOW);
  const h = isMobile ? 40 : 32;
  const btn: React.CSSProperties = { fontSize: 12.5, fontWeight: 700, padding: '0 14px', minHeight: h, borderRadius: 16, border: '1px solid var(--k-fecaca)', background: 'var(--c-surface)', color: 'var(--k-991b1b)', cursor: 'pointer', fontFamily: 'inherit', display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' };
  return (
    <div data-card="system-watch" role="status" style={{ background: 'var(--k-fef2f2)', border: '1px solid var(--k-fecaca)', borderRadius: 12, padding: '12px 14px', margin: '0 0 14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <b style={{ fontSize: 14, color: 'var(--k-991b1b)', flex: 1, minWidth: 0 }}>⚠ {problems.length === 1 ? 'Something behind the scenes needs a look' : `${problems.length} things behind the scenes need a look`}</b>
        <button type="button" style={btn} onClick={onOpen}>Open System health</button>
      </div>
      {list.map(p => (
        <div key={p.key} style={{ fontSize: 13.5, lineHeight: 1.45, color: 'var(--k-374151)', padding: '6px 0', borderTop: '1px solid var(--k-fecaca)', overflowWrap: 'anywhere' }}>
          {!p.sentence.startsWith(p.label) && <><b style={{ color: 'var(--k-991b1b)' }}>{p.label}.</b>{' '}</>}{p.sentence}
        </div>
      ))}
      {problems.length > SHOW && (
        <button type="button" onClick={() => setAll(a => !a)} style={{ ...btn, border: 'none', background: 'none', padding: 0, marginTop: 4 }}>{all ? 'Show fewer' : `Show ${problems.length - SHOW} more`}</button>
      )}
    </div>
  );
}
