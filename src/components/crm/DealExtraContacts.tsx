'use client';

import React, { useState } from 'react';

type Person = { id: string; first_name: string; last_name: string; business_name?: string | null; email?: string | null; phone?: string | null; cell_phone?: string | null };

const nameOf = (c: Person) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.replace(/\s+/g, ' ').trim() || c.email || 'Unnamed contact';

/** The other people on a deal, beside its Linked Contact. */
export default function DealExtraContacts({ clients, primaryId, ids, onChange, onOpen }: {
  clients: Person[];
  primaryId?: string | null;
  ids: string[];
  onChange: (ids: string[], who: string, added: boolean) => void;
  onOpen: (id: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');

  const people = ids.filter(id => id !== primaryId).map(id => clients.find(c => c.id === id)).filter((c): c is Person => !!c);
  const primary = clients.find(c => c.id === primaryId);
  const company = (primary?.business_name ?? '').trim().toLowerCase();
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const open = clients.filter(c => c.id !== primaryId && !ids.includes(c.id));
  // With nothing typed, offer the Linked Contact's coworkers first: that is the usual reason for a second person.
  const matches = (words.length
    ? open.filter(c => { const s = `${nameOf(c)} ${c.business_name ?? ''} ${c.email ?? ''}`.toLowerCase(); return words.every(w => s.includes(w)); })
    : company ? open.filter(c => (c.business_name ?? '').trim().toLowerCase() === company) : []
  ).slice(0, 8);

  const close = () => { setAdding(false); setQ(''); };

  return (
    <div>
      <div style={{ fontSize: 11, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--k-6b7280)', fontWeight: 500 }}>Additional Contacts</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
        {people.map(c => (
          <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, border: '1px solid var(--k-e5e7eb)', borderRadius: 8, padding: '4px 4px 4px 12px', background: 'var(--k-f9fafb)' }}>
            <button type="button" onClick={() => onOpen(c.id)} title="Open contact"
              style={{ flex: 1, minWidth: 0, textAlign: 'left', background: 'none', border: 'none', padding: '4px 0', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--k-111)' }}>{nameOf(c)}</div>
              <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', overflowWrap: 'anywhere' }}>{[c.email, c.cell_phone || c.phone].filter(Boolean).join(' · ') || 'No email or phone yet'}</div>
            </button>
            <button type="button" aria-label={`Remove ${nameOf(c)} from this deal`} title="Remove from this deal"
              onClick={() => onChange(ids.filter(id => id !== c.id), nameOf(c), false)}
              style={{ width: 40, height: 40, flexShrink: 0, background: 'none', border: 'none', color: 'var(--k-9ca3af)', fontSize: 16, cursor: 'pointer' }}>✕</button>
          </div>
        ))}
        {!adding ? (
          <button type="button" onClick={() => setAdding(true)}
            style={{ alignSelf: 'flex-start', background: 'none', border: '1px dashed #c9922c', borderRadius: 8, color: '#c9922c', fontSize: 13, fontWeight: 600, cursor: 'pointer', padding: '8px 14px', fontFamily: "'DM Sans',sans-serif" }}>
            + Add a contact to this deal
          </button>
        ) : (
          <div style={{ border: '1px solid var(--k-e5e7eb)', borderRadius: 10, padding: 8, background: 'var(--k-fff)' }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input className="crm-input" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, company or email…" style={{ flex: 1, minWidth: 0 }} />
              <button type="button" onClick={close} style={{ background: 'none', border: 'none', color: 'var(--k-6b7280)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
            </div>
            {matches.map(c => (
              <button type="button" key={c.id} onClick={() => { onChange([...ids, c.id], nameOf(c), true); close(); }}
                style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', borderTop: '1px solid var(--k-f3f4f6)', padding: '8px 4px', cursor: 'pointer', fontFamily: "'DM Sans',sans-serif" }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--k-111)' }}>{nameOf(c)}</div>
                <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', overflowWrap: 'anywhere' }}>{[c.business_name, c.email].filter(Boolean).join(' · ')}</div>
              </button>
            ))}
            {!matches.length && (
              <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', padding: '8px 4px 2px' }}>
                {words.length ? 'No match. Add them under Contacts first, then add them here.' : 'Start typing to find a contact.'}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
