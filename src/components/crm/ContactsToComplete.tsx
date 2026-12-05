'use client';
// "Contacts to complete": the cards worth filling in first, with free ways to find what is missing.
// The ranking is src/lib/contacts-to-complete.ts, run over the contacts this person already has on screen, so nobody
// sees a card here that they could not already open. Nothing on this screen changes a card until the person presses Save.
import { useEffect, useMemo, useRef, useState } from 'react';
import { TIER_TITLE, copilotQuestion, rankToComplete, type CompleteContact, type Missing, type Tier, type ToComplete } from '@/lib/contacts-to-complete';

export interface CompleteCard extends CompleteContact { city?: string | null; state?: string | null; type?: string | null }
export interface CompleteDeal { client_id?: string | null; additional_contact_ids?: string[] | null; type?: string | null; stage?: string | null }
type Suggestion = { field: 'phone' | 'person'; value: string; source: string };
interface Lookup {
  loading?: boolean; error?: string; suggestions?: Suggestion[];
  entity?: { name?: string; status?: string; formed?: string | null; address?: string; several?: { name: string; address: string; status: string }[] } | null;
  tried?: { properties: number; state: 'no-company' | 'not-found' | 'found' | 'several' };
}
interface Form { email: string; phone: string; first_name: string; last_name: string; note?: string; saving?: boolean; error?: string }

/** What one Copilot question with a web search costs, roughly (measured October 2026). Shown so the choice is informed. */
const COPILOT_COST = 'about 25¢';
const PAGE = 40;
const MISSING_SAY: Record<Missing, string> = { email: 'no email', phone: 'no phone', name: 'no person named' };
const titleOf = (c: CompleteCard) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || c.business_name || c.email || 'Unnamed contact';
const personOf = (c: CompleteCard) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim();

const S = {
  h: { fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--k-6b7280)', margin: '18px 0 8px' } as React.CSSProperties,
  card: { border: '1px solid var(--k-e5e7eb)', borderRadius: 12, padding: 12, background: 'var(--k-fff)', marginBottom: 10 } as React.CSSProperties,
  chip: { fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, padding: '2px 7px', borderRadius: 8, background: 'var(--k-fef3c7)', color: 'var(--k-92400e)', whiteSpace: 'nowrap' } as React.CSSProperties,
  muted: { fontSize: 12.5, color: 'var(--k-6b7280)', lineHeight: 1.45 } as React.CSSProperties,
  input: { width: '100%', minHeight: 40, padding: '8px 10px', border: '1px solid var(--k-d1d5db, var(--k-e5e7eb))', borderRadius: 8, fontSize: 16, background: 'var(--k-fff)', color: 'var(--k-111)', fontFamily: 'inherit' } as React.CSSProperties,
  btn: { minHeight: 38 } as React.CSSProperties,
  note: { fontSize: 13, color: 'var(--k-92400e)', background: 'var(--k-fef3c7)', border: '1px solid var(--c-warn-line)', borderRadius: 10, padding: '8px 10px', lineHeight: 1.45 } as React.CSSProperties,
};

export function ContactsToComplete<T extends CompleteCard>({ contacts, deals, token, onClose, onOpenCard, onSave, onAskCopilot }: {
  contacts: T[];
  deals: CompleteDeal[];
  token?: string;
  onClose: () => void;
  onOpenCard: (c: T) => void;
  /** Save the typed details onto the card. Resolves to null when saved, or to a sentence saying why not. */
  onSave: (c: T, patch: Record<string, string>) => Promise<string | null>;
  /** Open the Copilot with this question waiting in its box (the person sends it). */
  onAskCopilot?: (question: string) => void;
}) {
  const auth = useMemo(() => ({ 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }), [token]);
  const [skipped, setSkipped] = useState<Set<string> | null>(null);
  const [skipFailed, setSkipFailed] = useState(false);
  const [ownerOf, setOwnerOf] = useState<Map<string, string[]> | null>(null);
  const [open, setOpen] = useState<string | null>(null);              // the card whose form is open
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [lookups, setLookups] = useState<Record<string, Lookup>>({});
  const [shown, setShown] = useState(PAGE);
  const [justSkipped, setJustSkipped] = useState<T | null>(null);
  const [now] = useState(() => Date.now());
  const alive = useRef(true);
  // Set on every mount (React mounts twice in development), cleared when the window closes: answers that arrive later are dropped.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    fetch('/api/crm/contacts-to-complete', { headers: auth }).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(j => { if (alive.current) setSkipped(new Set<string>(j.skipped ?? [])); })
      .catch(() => { if (alive.current) { setSkipped(new Set()); setSkipFailed(true); } });
    // Owners of properties people have asked about. Slower, so the list shows without it and re-sorts when it arrives.
    fetch('/api/crm/owner-gaps', { headers: auth }).then(r => (r.ok ? r.json() : null)).then(j => {
      if (!alive.current) return;
      const m = new Map<string, string[]>();
      for (const row of (j?.rows ?? []) as { listing: string; linkedNoEmail?: { client_id: string }[] }[]) {
        for (const l of row.linkedNoEmail ?? []) m.set(l.client_id, [...(m.get(l.client_id) ?? []), row.listing]);
      }
      setOwnerOf(m);
    }).catch(() => { if (alive.current) setOwnerOf(new Map()); });
  }, [auth]);

  const onDeal = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of deals) {
      if (d.stage === 'Closed' || d.stage === 'Lost') continue;
      const say = [d.type, d.stage].filter(Boolean).join(' · ') || 'open deal';
      for (const id of [d.client_id, ...(d.additional_contact_ids ?? [])]) if (id && !m.has(id)) m.set(id, say);
    }
    return m;
  }, [deals]);

  const ranked = useMemo(() => rankToComplete(contacts, { ownerOf: ownerOf ?? new Map(), onDeal, skipped: skipped ?? new Set(), now }), [contacts, ownerOf, onDeal, skipped, now]);
  const rows = ranked.rows;
  const visible = rows.slice(0, shown);

  const formOf = (c: T): Form => forms[c.id] ?? { email: '', phone: '', first_name: '', last_name: '' };
  const EMPTY: Form = { email: '', phone: '', first_name: '', last_name: '' };
  const setForm = (id: string, patch: Partial<Form>) => setForms(prev => ({ ...prev, [id]: { ...(prev[id] ?? EMPTY), ...patch } }));

  const save = async (row: ToComplete<T>, anyway = false) => {
    const c = row.contact, f = formOf(c);
    const patch: Record<string, string> = {};
    if (row.missing.includes('email') && f.email.trim()) patch.email = f.email.trim();
    if (row.missing.includes('phone') && f.phone.trim()) patch.phone = f.phone.trim();
    if (row.missing.includes('name') && (f.first_name.trim() || f.last_name.trim())) { patch.first_name = f.first_name.trim(); patch.last_name = f.last_name.trim(); }
    if (!Object.keys(patch).length) { setForm(c.id, { error: 'Type at least one detail first.' }); return; }
    setForm(c.id, { saving: true, error: undefined });
    // The same advice Add contact gives: a likely typo or a domain that cannot receive email. It warns once; it never blocks.
    if (patch.email && !anyway) {
      try {
        const r = await fetch('/api/crm/email-check', { method: 'POST', headers: auth, body: JSON.stringify({ email: patch.email }) });
        const note = r.ok ? ((await r.json()).notes ?? {})[patch.email] as { text?: string } | undefined : undefined;
        if (!alive.current) return;
        if (note?.text) { setForm(c.id, { saving: false, note: note.text }); return; }
      } catch { /* the check is advice only */ }
    }
    const err = await onSave(c, patch);
    if (!alive.current) return;
    if (err) { setForm(c.id, { saving: false, error: err }); return; }
    setForms(prev => { const next = { ...prev }; delete next[c.id]; return next; });
    setOpen(null);
  };

  const lookUp = async (c: T) => {
    setOpen(c.id);
    setLookups(prev => ({ ...prev, [c.id]: { loading: true } }));
    try {
      const r = await fetch('/api/crm/contact-lookup', { method: 'POST', headers: auth, body: JSON.stringify({ id: c.id }) });
      const j = await r.json().catch(() => ({}));
      if (!alive.current) return;
      setLookups(prev => ({ ...prev, [c.id]: r.ok ? (j as Lookup) : { error: String(j.error ?? 'The lookup did not work just now.') } }));
    } catch { if (alive.current) setLookups(prev => ({ ...prev, [c.id]: { error: 'Could not reach the CRM. Check the connection and try again.' } })); }
  };
  const use = (c: T, s: Suggestion) => {
    if (s.field === 'phone') { setForm(c.id, { phone: s.value }); return; }
    const words = s.value.split(',')[0].trim().split(/\s+/);
    setForm(c.id, { first_name: words[0] ?? '', last_name: words.slice(1).join(' ') });
  };

  const skip = async (c: T, undo = false) => {
    const r = await fetch('/api/crm/contacts-to-complete', { method: 'POST', headers: auth, body: JSON.stringify({ action: undo ? 'unskip' : 'skip', id: c.id }) }).catch(() => null);
    if (!alive.current) return;
    if (!r?.ok) { setForm(c.id, { error: 'That could not be saved just now.' }); setOpen(c.id); return; }
    setSkipped(prev => { const next = new Set(prev ?? []); if (undo) next.delete(c.id); else next.add(c.id); return next; });
    setJustSkipped(undo ? null : c);
  };

  let lastTier: Tier | null = null;
  return (
    <div className="overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ maxWidth: 720, width: '94vw', maxHeight: '90vh', display: 'flex', flexDirection: 'column', padding: 0 }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '18px 22px', background: '#111', color: '#fff', borderRadius: '12px 12px 0 0' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 20, fontWeight: 700 }}>Contacts to complete</div>
            <div style={{ fontSize: 12.5, color: 'rgba(255,255,255,.6)', marginTop: 2 }}>
              {skipped === null ? 'Loading…' : rows.length === 0 ? 'Nothing waiting' : `${rows.length.toLocaleString()} card${rows.length === 1 ? '' : 's'}, most useful first`}
            </div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,.6)', fontSize: 22, cursor: 'pointer', lineHeight: 1, minWidth: 40, minHeight: 40 }}>✕</button>
        </div>

        <div style={{ overflowY: 'auto', padding: '6px 20px 20px', flex: 1 }}>
          {skipFailed && <div role="alert" style={{ ...S.note, marginTop: 14 }}>The list of skipped cards could not be loaded, so cards you skipped earlier may show again.</div>}
          {justSkipped && (
            <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 13, background: 'var(--k-f9fafb)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, padding: '8px 12px', marginTop: 14, color: 'var(--k-111)' }}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{titleOf(justSkipped)} is off this list for 90 days.</span>
              <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ minHeight: 36, flexShrink: 0 }} onClick={() => skip(justSkipped, true)}>Undo</button>
            </div>
          )}

          {skipped !== null && rows.length === 0 && (
            <div style={{ textAlign: 'center', padding: '40px 20px', color: 'var(--k-6b7280)' }}>
              <div style={{ fontSize: 40, marginBottom: 10 }}>✨</div>
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--k-111)' }}>No cards waiting to be completed</div>
              <div style={{ fontSize: 13, marginTop: 4 }}>Everyone tied to a deal, added lately or contacted this year has an email and a phone number.</div>
            </div>
          )}

          {skipped !== null && visible.map(row => {
            const c = row.contact, f = formOf(c), lk = lookups[c.id], isOpen = open === c.id;
            const header = row.tier !== lastTier ? TIER_TITLE[row.tier] : null;
            lastTier = row.tier;
            return (
              <div key={c.id}>
                {header && <div style={S.h}>{header}</div>}
                <div style={S.card}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                      <button onClick={() => onOpenCard(c)} title="Open the card" style={{ background: 'none', border: 'none', padding: '7px 0', margin: '-7px 0', minHeight: 40, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', fontSize: 14.5, fontWeight: 700, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>{titleOf(c)}</button>
                      <div style={{ ...S.muted, overflowWrap: 'anywhere' }}>{[personOf(c) ? c.business_name : '', c.email, c.phone || c.cell_phone, c.type].filter(Boolean).join(' · ')}</div>
                      <div style={{ fontSize: 13, color: 'var(--k-374151, var(--k-111))', marginTop: 4, lineHeight: 1.45 }}>{row.why}</div>
                    </div>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      {row.missing.map(m => <span key={m} style={S.chip}>{MISSING_SAY[m]}</span>)}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                    <button className="crm-btn crm-btn-gold crm-btn-sm" style={S.btn} onClick={() => setOpen(isOpen ? null : c.id)} aria-expanded={isOpen}>{isOpen ? 'Close' : 'Add details'}</button>
                    <button className="crm-btn crm-btn-ghost crm-btn-sm" style={S.btn} disabled={lk?.loading} onClick={() => lookUp(c)} title="Looks in the CRM's property records and the Texas state business records. Free. Nothing is changed.">{lk?.loading ? 'Looking…' : 'Look up (free)'}</button>
                    {onAskCopilot && <button className="crm-btn crm-btn-ghost crm-btn-sm" style={S.btn} onClick={() => onAskCopilot(copilotQuestion(c))} title="Opens the Copilot with a question ready. Nothing is sent until you press send.">Ask Copilot ({COPILOT_COST})</button>}
                    <button className="crm-btn crm-btn-ghost crm-btn-sm" style={S.btn} onClick={() => skip(c)} title="Take this card off the list for 90 days">Skip 90 days</button>
                  </div>

                  {isOpen && (
                    <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--k-f1f5f9)' }}>
                      {lk && !lk.loading && (
                        <div style={{ marginBottom: 12 }}>
                          {lk.error && <div role="alert" style={S.note}>{lk.error}</div>}
                          {lk.entity?.name && <div style={{ ...S.muted, marginBottom: 6, overflowWrap: 'anywhere' }}>Texas state record: <b style={{ color: 'var(--k-111)' }}>{lk.entity.name}</b>{[lk.entity.status, lk.entity.formed ? `formed ${lk.entity.formed.slice(0, 4)}` : '', lk.entity.address].filter(Boolean).map(x => ` · ${x}`).join('')}</div>}
                          {lk.entity?.several && <div style={{ ...S.muted, marginBottom: 6, overflowWrap: 'anywhere' }}>Several Texas companies have this name, so none was picked: {lk.entity.several.map(x => `${x.name} (${x.address})`).join('; ')}.</div>}
                          {(lk.suggestions ?? []).map(s => (
                            <div key={s.field + s.value} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '7px 10px', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, marginBottom: 6, background: 'var(--k-f9fafb)' }}>
                              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>{s.value}</div>
                                <div style={{ fontSize: 12, color: 'var(--k-6b7280)', overflowWrap: 'anywhere' }}>{s.source}</div>
                              </div>
                              <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ minHeight: 36, flexShrink: 0 }} onClick={() => use(c, s)}>{s.field === 'phone' ? 'Use this number' : 'Use this name'}</button>
                            </div>
                          ))}
                          {!lk.error && (lk.suggestions ?? []).length === 0 && (
                            <div style={S.muted}>
                              Nothing found{lk.tried?.state === 'no-company' ? ' in the property records (there is no company name to look up with the state)' : lk.tried?.state === 'several' ? ' that could be tied to this card for certain' : ' in the property records or the Texas state business records'}.
                              {onAskCopilot ? ' The Copilot can search wider.' : ''}
                            </div>
                          )}
                          {(lk.suggestions ?? []).some(s => s.field === 'person') && <div style={{ ...S.muted, marginTop: 4 }}>The state record names the people behind a company. It does not list phone numbers or emails.</div>}
                        </div>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
                        {row.missing.includes('email') && <label style={S.muted}>Email<input style={S.input} type="email" inputMode="email" autoCapitalize="none" autoCorrect="off" value={f.email} onChange={e => setForm(c.id, { email: e.target.value, note: undefined, error: undefined })} /></label>}
                        {row.missing.includes('phone') && <label style={S.muted}>Phone<input style={S.input} type="tel" inputMode="tel" value={f.phone} onChange={e => setForm(c.id, { phone: e.target.value, error: undefined })} /></label>}
                        {row.missing.includes('name') && <>
                          <label style={S.muted}>First name<input style={S.input} value={f.first_name} onChange={e => setForm(c.id, { first_name: e.target.value, error: undefined })} /></label>
                          <label style={S.muted}>Last name<input style={S.input} value={f.last_name} onChange={e => setForm(c.id, { last_name: e.target.value, error: undefined })} /></label>
                        </>}
                      </div>
                      {f.note && <div role="note" style={{ ...S.note, marginTop: 10 }}>{f.note}</div>}
                      {f.error && <div role="alert" style={{ ...S.note, marginTop: 10 }}>{f.error}</div>}
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                        <button className="crm-btn crm-btn-gold crm-btn-sm" style={S.btn} disabled={f.saving} onClick={() => save(row, !!f.note)}>{f.saving ? 'Saving…' : f.note ? 'Save anyway' : 'Save to the card'}</button>
                        <button className="crm-btn crm-btn-ghost crm-btn-sm" style={S.btn} onClick={() => onOpenCard(c)}>Open the card</button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {skipped !== null && rows.length > shown && (
            <div style={{ textAlign: 'center', marginTop: 6 }}>
              <button className="crm-btn crm-btn-ghost" style={{ minHeight: 40 }} onClick={() => setShown(n => n + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more</button>
            </div>
          )}
          {skipped !== null && ownerOf === null && <div style={{ ...S.muted, marginTop: 12 }} role="status">Still checking which properties have an owner with no email…</div>}
          {skipped !== null && (ranked.leftOut.mailOnly + ranked.leftOut.nothing > 0) && (
            <div style={{ ...S.muted, marginTop: 16 }}>
              Not listed here: {[ranked.leftOut.mailOnly ? `${ranked.leftOut.mailOnly.toLocaleString()} mail-only cards` : '', ranked.leftOut.nothing ? `${ranked.leftOut.nothing.toLocaleString()} cards with nothing on them` : ''].filter(Boolean).join(' and ')} that came in as whole lists (county owner records, broker firm cards, prospect lists) and have not been worked yet. They are under the &ldquo;Mail only&rdquo; and &ldquo;No way to reach&rdquo; chips on the Contacts page.
            </div>
          )}
        </div>
        <div style={{ padding: '12px 20px', borderTop: '1px solid var(--k-eee)', display: 'flex', justifyContent: 'flex-end' }}>
          <button className="crm-btn crm-btn-ghost" style={{ minHeight: 40 }} onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
