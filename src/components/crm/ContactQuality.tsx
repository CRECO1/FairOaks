'use client';

import React, { useState } from 'react';
import { MATCH_REASON, type ContactMatch, type MatchContact } from '@/lib/contact-match';
import { HOLD_LABEL, bounceTone, holdReasonOf } from '@/lib/campaign-delivery';

/**
 * The small "keep the contact list clean" pieces the CRM shows in several places (2026-12): the "already on file"
 * warning in Add contact, the window after a spreadsheet import, and a campaign's delivery figures and held-back list.
 * They live here, outside the main CRM file, so each can be put on a test page by itself. All colours are theme
 * tokens, so light and dark both work, and every button is a real <button> a thumb can hit.
 */

type Person = MatchContact & { id: string };
const fullName = (c: MatchContact) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim();
const nameAndCompany = (c: MatchContact) => {
  const n = fullName(c);
  return { name: n || c.business_name || '(no name)', company: n && c.business_name ? c.business_name : '' };
};

/** Add contact: people already on file who look like the one being typed in. */
export function AlreadyOnFile<T extends Person>({ matches, onOpen }: { matches: ContactMatch<T>[]; onOpen: (contact: T) => void }) {
  if (!matches.length) return null;
  const sameEmail = matches.some(m => m.kind === 'email');
  return (
    <div role="alert" style={{ margin: '0 28px 12px', padding: '12px 14px', background: 'var(--k-fef3c7)', border: '1px solid var(--c-warn-line)', borderRadius: 10, flexShrink: 0 }}>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-92400e)', marginBottom: 6 }}>
        {matches.some(m => m.strong) ? 'This looks like someone already on file' : 'Someone with this name is already on file'}
      </div>
      {matches.map(m => {
        const { name, company } = nameAndCompany(m.contact);
        return (
          <div key={m.contact.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 150, fontSize: 13, color: 'var(--k-111)', lineHeight: 1.4, overflowWrap: 'anywhere' }}>
              <b>{name}</b>{company ? ` · ${company}` : ''}
              <span style={{ color: 'var(--k-6b7280)' }}> · {MATCH_REASON[m.kind]}</span>
            </div>
            <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" style={{ flexShrink: 0, minHeight: 36 }} onClick={() => onOpen(m.contact)}>Open that card</button>
          </div>
        );
      })}
      <div style={{ fontSize: 12, color: 'var(--k-6b7280)', marginTop: 6, lineHeight: 1.45 }}>
        {sameEmail
          ? 'Two cards cannot share an email address. Open the card on file, or change the email above.'
          : 'A different person? Choose "Add anyway". What you typed is kept either way.'}
      </div>
    </div>
  );
}

export interface ImportReview {
  /** Rows not added because they look like someone already on file. `record` is the row, ready to insert. */
  held: { record: Record<string, unknown>; label: string; matched: string; why: string }[];
  /** Imported emails that look mistyped or sit at a domain that cannot receive email. */
  emailNotes: { label: string; email: string; text: string }[];
  /** Imported rows that share only a name with someone on file (added, and counted). */
  sameName: number;
  adding?: boolean;
}

/** After a spreadsheet import: what was held out, and which imported emails to check. */
export function ImportReviewWindow({ review, onAddAnyway, onClose }: { review: ImportReview; onAddAnyway: () => void; onClose: () => void }) {
  const row: React.CSSProperties = { padding: '8px 10px', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, background: 'var(--k-fff)', fontSize: 13, lineHeight: 1.45 };
  const close = () => { if (!review.adding) onClose(); };
  const nHeld = review.held.length, nNotes = review.emailNotes.length;
  return (
    <div className="overlay" onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="modal" style={{ maxWidth: 640, width: '94vw', maxHeight: '86vh', display: 'flex', flexDirection: 'column', padding: 0 }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '18px 22px', background: '#111', color: '#fff', borderRadius: '12px 12px 0 0' }}>
          <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 20, fontWeight: 700 }}>Import: a few rows to look at</div>
          <button onClick={close} aria-label="Close" style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,.6)', fontSize: 22, cursor: 'pointer', lineHeight: 1, minWidth: 40, minHeight: 40 }}>✕</button>
        </div>
        <div style={{ overflowY: 'auto', padding: 20, flex: 1 }}>
          {nHeld > 0 && (
            <div style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--k-111)', marginBottom: 4 }}>{nHeld} row{nHeld === 1 ? ' was' : 's were'} not added: {nHeld === 1 ? 'it looks' : 'they look'} like someone already on file</div>
              <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginBottom: 10 }}>Nothing was changed on the cards on file. If these are different people, add them anyway.</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {review.held.slice(0, 200).map((h, i) => (
                  <div key={i} style={row}>
                    <div style={{ fontWeight: 600, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>{h.label}</div>
                    <div style={{ color: 'var(--k-6b7280)', fontSize: 12.5, overflowWrap: 'anywhere' }}>On file: {h.matched} · {h.why}</div>
                  </div>
                ))}
                {nHeld > 200 && <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)' }}>and {nHeld - 200} more</div>}
              </div>
            </div>
          )}
          {nNotes > 0 && (
            <div style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--k-111)', marginBottom: 4 }}>{nNotes} imported email{nNotes === 1 ? '' : 's'} to check</div>
              <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginBottom: 10 }}>These contacts were imported as written. Fix the address on the card if it is wrong.</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {review.emailNotes.slice(0, 200).map((n, i) => (
                  <div key={i} style={row}>
                    <div style={{ fontWeight: 600, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>{n.label} · {n.email}</div>
                    <div style={{ color: 'var(--k-b45309)', fontSize: 12.5 }}>{n.text}</div>
                  </div>
                ))}
                {nNotes > 200 && <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)' }}>and {nNotes - 200} more</div>}
              </div>
            </div>
          )}
          {review.sameName > 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', lineHeight: 1.45 }}>
              {review.sameName} imported row{review.sameName === 1 ? ' shares' : 's share'} only a name with someone on file. {review.sameName === 1 ? 'It was' : 'They were'} added, since two people can have the same name.
            </div>
          )}
        </div>
        <div style={{ padding: '12px 20px', borderTop: '1px solid var(--k-eee)', display: 'flex', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' }}>
          {nHeld > 0 && (
            <button className="crm-btn crm-btn-ghost" disabled={!!review.adding} onClick={onAddAnyway}>
              {review.adding ? 'Adding…' : `Add ${nHeld === 1 ? 'it' : `these ${nHeld}`} anyway`}
            </button>
          )}
          <button className="crm-btn crm-btn-gold" disabled={!!review.adding} onClick={close}>Done</button>
        </div>
      </div>
    </div>
  );
}

const toneColor = (rate: number | null) => {
  const t = bounceTone(rate);
  return t === 'bad' ? '#ef4444' : t === 'watch' ? 'var(--k-b45309)' : 'var(--k-6b7280)';
};

/** One line under a campaign in the list: "5 bounced (4%) · 89 held back". Nothing when there is nothing to say. */
export function DeliveryLine({ bounced, rate, held }: { bounced?: number | null; rate?: number | null; held?: number | null }) {
  const b = bounced ?? 0, h = held ?? 0;
  if (b <= 0 && h <= 0) return null;
  const parts = [b > 0 ? `${b} bounced (${rate ?? 0}%)` : '', h > 0 ? `${h} held back` : ''].filter(Boolean);
  return (
    <div style={{ fontSize: 11.5, marginTop: 2, whiteSpace: 'nowrap', fontWeight: bounceTone(rate ?? null) === 'ok' ? 500 : 700, color: toneColor(rate ?? null) }}>
      {parts.join(' · ')}
    </div>
  );
}

/** Two cards for a campaign's figures: Bounced, and Held back (tap to see who). Each shows only when above zero. */
export function DeliveryCards({ bounced, rate, held, onSeeHeld }: { bounced: number; rate: number | null; held: number; onSeeHeld: () => void }) {
  const tone = bounceTone(rate);
  return (
    <>
      {bounced > 0 && (
        <div style={{ background: tone === 'bad' ? 'var(--k-fff5f5)' : 'var(--k-fff)', border: `1px solid ${tone === 'bad' ? 'var(--k-fecaca)' : 'var(--k-e5e7eb)'}`, borderRadius: 12, padding: '14px 12px', textAlign: 'center' }}>
          <div style={{ fontSize: 11, color: tone === 'ok' ? 'var(--k-9ca3af)' : toneColor(rate), textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>Bounced</div>
          <div style={{ fontSize: 26, fontWeight: 700, color: tone === 'bad' ? 'var(--k-dc2626)' : 'var(--k-111)' }}>{bounced}</div>
          <div style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>{rate ?? 0}% of sent</div>
        </div>
      )}
      {held > 0 && (
        <button onClick={onSeeHeld} title="See who was held back and why" style={{ background: 'var(--k-fffbf2)', border: '1px solid var(--c-warn-line)', borderRadius: 12, padding: '14px 12px', textAlign: 'center', cursor: 'pointer', font: 'inherit' }}>
          <div style={{ fontSize: 11, color: 'var(--k-b45309)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>Held back</div>
          <div style={{ fontSize: 26, fontWeight: 700, color: 'var(--k-92400e)' }}>{held}</div>
          <div style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>not mailed · see who</div>
        </button>
      )}
    </>
  );
}

export interface HeldPerson { clientId: string; name: string; email?: string | null; note?: string | null }

/**
 * Who a campaign held back instead of mailing, and why. The broker can release an address known to be good: two taps
 * (the second confirms), one person at a time. Releasing sends nothing from here; the scheduled sender does, on its
 * next run. `released` holds the people already released in this sitting.
 */
export function HeldBackList({ people, canRelease, released, onRelease }: {
  people: HeldPerson[];
  canRelease: boolean;
  released: ReadonlySet<string>;
  /** Resolves when the request is over, whatever the outcome (the caller shows the result). */
  onRelease: (clientId: string) => Promise<void>;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!people.length) return null;
  const release = async (id: string) => { setBusy(id); try { await onRelease(id); } finally { setBusy(null); setAsking(null); } };
  return (
    <div style={{ border: '1px solid var(--c-warn-line)', background: 'var(--k-fffbf2)', borderRadius: 10, padding: '12px 14px', marginBottom: 14 }}>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-92400e)' }}>{people.length} held back (not mailed)</div>
      <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', margin: '2px 0 10px', lineHeight: 1.45 }}>
        These addresses were not mailed, to protect your sender reputation. Nobody was removed or unsubscribed.
        {canRelease ? ' If you know an address is good, release it and it goes out with the next send run (within about 15 minutes).' : ' The broker can release an address that is known to be good.'}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {people.slice(0, 300).map(p => {
          const reason = holdReasonOf(p.note);
          return (
            <div key={p.clientId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 8, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 180 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>
                  {p.name}{p.email && p.email !== p.name ? <span style={{ fontWeight: 400, color: 'var(--k-6b7280)' }}> · {p.email}</span> : null}
                </div>
                <div style={{ fontSize: 12, color: 'var(--k-b45309)' }}>Held back: {reason ? HOLD_LABEL[reason] : 'risky address'}</div>
              </div>
              {released.has(p.clientId)
                ? <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--k-16a34a)' }}>✓ Released, goes out with the next run</span>
                : canRelease && (asking === p.clientId
                  ? (
                    <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button className="crm-btn crm-btn-gold crm-btn-sm" style={{ minHeight: 36 }} disabled={busy === p.clientId} onClick={() => release(p.clientId)}>{busy === p.clientId ? 'Releasing…' : 'Yes, send to this address'}</button>
                      <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ minHeight: 36 }} disabled={busy === p.clientId} onClick={() => setAsking(null)}>Cancel</button>
                    </span>
                  )
                  : <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ minHeight: 36 }} onClick={() => setAsking(p.clientId)}>{reason === 'dead-domain' ? 'Address fixed, try again' : 'Address is good, send'}</button>)}
            </div>
          );
        })}
        {people.length > 300 && <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)' }}>and {people.length - 300} more</div>}
      </div>
    </div>
  );
}

/** The amber note at the top of the Merge duplicates window while merging is switched off. */
export function MergeOffNote() {
  return (
    <div role="note" style={{ fontSize: 13, color: 'var(--k-92400e)', background: 'var(--k-fef3c7)', border: '1px solid var(--c-warn-line)', borderRadius: 10, padding: '10px 12px', marginBottom: 14, lineHeight: 1.45 }}>
      <b>Merging is switched off for now.</b> The old merge did not move every record linked to a card (emails, calls, texts, campaign history), so it is being rebuilt. You can still review the groups below; nothing here changes a contact.
    </div>
  );
}
