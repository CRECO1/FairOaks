'use client';

import React, { useEffect, useState } from 'react';
import { pendingSends, subscribePendingSends } from '@/lib/pending-sends';

// The Undo that follows you. A send waits 5 seconds ("Sending in 5… Undo") inside the composer that started it. If that composer
// is out of reach while the countdown runs (the email window was minimized, switched to its Drafts list, covered, or scrolled
// away), this small bar shows the same countdown and the same Undo at the top of the screen, wherever you are in the CRM.
// When the composer's own Undo can be pressed, the bar stays away. Mounted once (CRMApp).
export default function PendingSendBar() {
  const [, redraw] = useState(0);
  useEffect(() => subscribePendingSends(() => redraw(n => n + 1)), []);
  const all = pendingSends();
  // While anything is counting down, look again a few times a second: a composer goes out of reach without telling anyone.
  useEffect(() => {
    if (!all.length) return;
    const t = setInterval(() => redraw(n => n + 1), 250);
    return () => clearInterval(t);
  }, [all.length]);
  const hidden = all.filter(e => { try { return !e.reachable(); } catch { return true; } });
  if (!hidden.length) return null;
  return (
    <div style={{ position: 'fixed', top: 'calc(10px + env(safe-area-inset-top))', left: '50%', transform: 'translateX(-50%)', zIndex: 2500, display: 'flex', flexDirection: 'column', gap: 8, width: 'max-content', maxWidth: 'calc(100vw - 24px)', fontFamily: "'DM Sans',sans-serif" }}>
      {hidden.map(e => (
        <div key={e.id} role="status" aria-live="polite"
          style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 8px 8px 16px', background: '#111', color: '#fff', borderRadius: 14, boxShadow: '0 10px 30px rgba(0,0,0,.35)', border: '1px solid rgba(255,255,255,.14)' }}>
          <span style={{ minWidth: 0, flex: 1, fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Sending to {e.label} in {e.seconds}…
          </span>
          <button type="button" onClick={e.undo}
            style={{ flexShrink: 0, minHeight: 44, padding: '0 20px', background: '#fff', color: '#111', border: 'none', borderRadius: 10, fontSize: 14.5, fontWeight: 800, cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
            Undo
          </button>
        </div>
      ))}
    </div>
  );
}
