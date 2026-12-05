'use client';

import React, { useEffect, useState } from 'react';
import { hasPendingSend, subscribePendingSends } from '@/lib/pending-sends';

// "A new version of the CRM is ready." After a deploy, a tab that was already open keeps the old screens until it is reloaded;
// on 2026-12-04 an old Merge window kept pressing a button the new server no longer answered. This asks the server, when you
// come back to the tab (at most every 5 minutes, and every 15 while it stays open), whether the tab is still the current
// version, and if not shows one quiet line with a Reload button. It never reloads by itself, takes no focus, sits below the
// email window so it cannot cover what you are writing, and hides while an email is counting down to send.
const BUILD = process.env.NEXT_PUBLIC_BUILD_ID ?? '';
const EVERY_MS = 5 * 60_000, IDLE_MS = 15 * 60_000, LATER_MS = 30 * 60_000;

export default function VersionNotice({ isMobile }: { isMobile: boolean }) {
  const [stale, setStale] = useState(false);
  const [laterUntil, setLaterUntil] = useState(0);
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!BUILD) return; // local and preview builds: nothing to compare
    let last = 0, off = false;
    const check = async () => {
      if (off || document.visibilityState !== 'visible' || Date.now() - last < EVERY_MS) return;
      last = Date.now();
      try {
        const r = await fetch(`/api/version?v=${encodeURIComponent(BUILD)}`, { cache: 'no-store' });
        const j = r.ok ? await r.json().catch(() => null) as { current?: boolean } | null : null;
        if (!off && j && j.current === false) setStale(true);
      } catch { /* offline: ask again next time */ }
    };
    const first = setTimeout(check, 60_000);
    const idle = setInterval(check, IDLE_MS);
    window.addEventListener('focus', check); document.addEventListener('visibilitychange', check);
    return () => { off = true; clearTimeout(first); clearInterval(idle); window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check); };
  }, []);
  useEffect(() => subscribePendingSends(() => redraw(n => n + 1)), []);
  useEffect(() => {
    if (!laterUntil) return;
    const t = setTimeout(() => redraw(n => n + 1), Math.max(0, laterUntil - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [laterUntil]);
  if (!stale || hasPendingSend() || Date.now() < laterUntil) return null;
  const btn: React.CSSProperties = { minHeight: isMobile ? 40 : 32, padding: '0 14px', borderRadius: 9, fontSize: 13.5, fontWeight: 700, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" };
  return (
    <div role="status" aria-live="polite"
      style={{ position: 'fixed', zIndex: 1100, ...(isMobile ? { left: 10, right: 10, top: 'calc(8px + env(safe-area-inset-top))' } : { left: 16, bottom: 16, maxWidth: 420 }),
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px 10px 14px', background: '#111', color: '#fff', borderRadius: 14, boxShadow: '0 10px 30px rgba(0,0,0,.3)', border: '1px solid rgba(255,255,255,.14)', fontFamily: "'DM Sans',sans-serif" }}>
      <span style={{ flex: '1 1 180px', minWidth: 0, fontSize: 13.5, lineHeight: 1.4 }}>
        <b>A new version of the CRM is ready.</b> Reload when you are at a good stopping point. Drafts are kept.
      </span>
      <button type="button" onClick={() => window.location.reload()} style={{ ...btn, border: 'none', background: '#c9922c', color: '#fff' }}>Reload</button>
      <button type="button" onClick={() => setLaterUntil(Date.now() + LATER_MS)} style={{ ...btn, border: '1px solid rgba(255,255,255,.35)', background: 'transparent', color: '#fff' }}>Later</button>
    </div>
  );
}
