'use client';
// Every scheduled job in one list, for the owner's System health window: is it running, when did it last do real
// work, and what needs a look. Lives inside the BackupStatus modal, which is always light, so plain colours here.
// The server enforces the owner gate (/api/crm/job-runs?group=all).
import React, { useEffect, useState } from 'react';

type Run = { ran_at: string; ok: boolean; summary: string | null };
type Job = { key: string; label: string; when: string; group?: string; status: 'ok' | 'failed' | 'late' | 'quiet' | 'never' | 'waiting'; runs: Run[]; lastReal: { ran_at: string } | null; realLabel?: string; maxHours?: number };
type Problem = { key: string; label: string; kind: string; sentence: string };

const at = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const BAD = new Set(['failed', 'late', 'quiet']);
const DOT: Record<Job['status'], string> = { ok: '#16a34a', failed: '#dc2626', late: '#dc2626', quiet: '#f59e0b', never: '#d1d5db', waiting: '#d1d5db' };
const WORD: Record<Job['status'], string> = { ok: 'running', failed: 'failing', late: 'stopped', quiet: 'producing nothing', never: 'no run recorded yet', waiting: 'waiting for its first event' };

export default function JobsHealth({ token }: { token?: string }) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/crm/job-runs?group=all', { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then(r => (r.ok ? r.json() : r.json().then(j => Promise.reject(j.error || 'Could not load'), () => Promise.reject('Could not load'))))
      .then(j => { if (!cancelled) { setJobs(j.jobs || []); setProblems(j.problems || []); } })
      .catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; };
  }, [token]);

  if (error) return <div style={{ fontSize: 13, color: '#dc2626', padding: '8px 2px' }}>Scheduled jobs: {error}</div>;
  if (!jobs) return <div style={{ fontSize: 13, color: '#9ca3af', padding: '8px 2px' }}>Checking scheduled jobs…</div>;

  const scheduled = jobs.filter(j => j.maxHours);
  const bad = jobs.filter(j => BAD.has(j.status));
  const sorted = [...bad, ...jobs.filter(j => !BAD.has(j.status))];
  const good = problems.length === 0;
  return (
    <div>
      <div style={{ background: good ? '#dcfce7' : '#fee2e2', color: good ? '#166534' : '#991b1b', borderRadius: 10, padding: '12px 14px' }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>{good ? `All ${scheduled.length} scheduled jobs are running` : problems.length === 1 ? '1 thing needs a look' : `${problems.length} things need a look`}</div>
        {good && <div style={{ fontSize: 13, marginTop: 2 }}>You get a phone alert and an email when one fails, stops, or produces nothing for too long.</div>}
        {problems.map(p => <div key={p.key} style={{ fontSize: 13, marginTop: 6, overflowWrap: 'anywhere' }}>{!p.sentence.startsWith(p.label) && <><b>{p.label}.</b>{' '}</>}{p.sentence}</div>)}
      </div>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        style={{ marginTop: 8, background: 'none', border: '1px solid #e5e7eb', borderRadius: 16, padding: '0 14px', minHeight: 36, fontSize: 12.5, fontWeight: 700, color: '#374151', cursor: 'pointer', fontFamily: 'inherit' }}>
        {open ? 'Hide the list' : `Show all ${jobs.length} jobs`}
      </button>
      {open && (
        <div style={{ marginTop: 6 }}>
          {sorted.map(j => {
            const last = j.runs[0];
            return (
              <div key={j.key} style={{ display: 'flex', gap: 10, padding: '9px 2px', borderBottom: '1px solid #f3f4f6' }}>
                <span aria-hidden style={{ width: 10, height: 10, borderRadius: 5, background: DOT[j.status], marginTop: 5, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0, fontSize: 13.5, overflowWrap: 'anywhere' }}>
                  <div><b style={{ color: '#1f2937' }}>{j.label}</b> <span style={{ color: BAD.has(j.status) ? '#991b1b' : '#6b7280', fontSize: 12 }}>· {WORD[j.status]}</span></div>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>{j.when}</div>
                  {last && <div style={{ fontSize: 12, color: last.ok ? '#0f766e' : '#b91c1c' }}>{last.ok ? '✓' : '✗'} {at(last.ran_at)} · {last.summary}</div>}
                  {j.realLabel && j.realLabel !== 'ran' && j.lastReal && <div style={{ fontSize: 11.5, color: '#9ca3af' }}>Last real work ({j.realLabel}): {at(j.lastReal.ran_at)}</div>}
                </div>
              </div>
            );
          })}
          <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 8, lineHeight: 1.5 }}>Jobs that run many times an hour write a “nothing to do” line about once an hour; failures and real work are always written.</div>
        </div>
      )}
    </div>
  );
}
