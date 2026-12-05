'use client';
// The Merge duplicates window. It shows the groups the shared matcher found (src/lib/contact-match.ts), how many linked
// records each card has, and, before anything is merged, a preview that is the real merge done and undone on the
// server, so the numbers are exactly what will move. All the work is in POST /api/crm/merge-contacts and the database
// function behind it; this file only shows and asks.
import { useEffect, useMemo, useRef, useState } from 'react';
import { MATCH_REASON, type MatchKind } from '@/lib/contact-match';
import { countPhrase, suggestKeeper } from '@/lib/merge-contacts-rules';

export interface MergeCard {
  id: string;
  first_name?: string | null; last_name?: string | null; business_name?: string | null;
  email?: string | null; phone?: string | null; cell_phone?: string | null;
  type?: string | null; tags?: string[] | null;
  unsubscribed_at?: string | null; lead_hold?: boolean | null; created_at?: string | null;
}
export interface MergeGroup<T extends MergeCard = MergeCard> { key: string; kind: MatchKind; strong: boolean; members: T[] }

interface Counts { total: number; lines: { say: string; n: number }[] }
interface Preview {
  stamp: string; needsConfirm: boolean; keeperName: string; dupName: string; recordsMoved: number;
  moves: { say: string; n: number }[]; combined: { say: string; n: number }[];
  changes: { label: string; from: string; to: string }[];
  conflicts: { say: string; kept: string; other: string }[];
  warnings: { kind: string; text: string }[];
}
interface View { groupKey: string; keeperId: string; dupId: string; preview?: Preview; error?: string; confirmed: boolean; merging: boolean }

const nameOf = (c: MergeCard) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim();
const titleOf = (c: MergeCard) => nameOf(c) || c.business_name || c.email || '(no name)';
const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const S = {
  h: { fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--k-6b7280)', margin: '0 0 6px' } as React.CSSProperties,
  box: { border: '1px solid var(--k-e5e7eb)', borderRadius: 10, padding: 12, background: 'var(--k-fff)', marginBottom: 12 } as React.CSSProperties,
  warn: { fontSize: 13, color: 'var(--k-92400e)', background: 'var(--k-fef3c7)', border: '1px solid var(--c-warn-line)', borderRadius: 10, padding: '10px 12px', lineHeight: 1.45 } as React.CSSProperties,
  chip: { flexShrink: 0, fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, padding: '2px 7px', borderRadius: 8 } as React.CSSProperties,
  muted: { fontSize: 12.5, color: 'var(--k-6b7280)', lineHeight: 1.45 } as React.CSSProperties,
};

export function MergeContactsWindow<T extends MergeCard>({ groups, token, onClose, onMerged, toast }: {
  groups: MergeGroup<T>[];
  token?: string;
  onClose: () => void;
  /** A merge went through: `keeper` is the kept card as it now is, `dupId` the card that is gone. */
  onMerged: (keeper: Record<string, unknown>, dupId: string) => void;
  toast: (msg: string) => void;
}) {
  const [list, setList] = useState<MergeGroup<T>[]>(groups);
  const [counts, setCounts] = useState<Record<string, Counts>>({});
  const [countsState, setCountsState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [picked, setPicked] = useState<Record<string, string>>({});       // group → the card the person chose to keep
  const [view, setView] = useState<View | null>(null);
  const [undo, setUndo] = useState<{ group: MergeGroup<T>; at: number } | null>(null);
  const [busyGroup, setBusyGroup] = useState<string | null>(null);
  const [done, setDone] = useState<{ keeper: string; moved: number } | null>(null);   // the merge that just went through, said plainly in the window
  const alive = useRef(true);
  // Set on every mount (React mounts twice in development), cleared when the window closes: answers that arrive later are dropped.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const post = async (body: Record<string, unknown>) => {
    try {
      const res = await fetch('/api/crm/merge-contacts', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      return { ok: res.ok, json: json as Record<string, unknown> };
    } catch { return { ok: false, json: { error: 'Could not reach the CRM. Check the connection and try again.' } as Record<string, unknown> }; }
  };

  const loadCounts = async (ids: string[]) => {
    if (!ids.length) { setCountsState('ok'); return; }
    const r = await post({ action: 'list', ids });
    if (!alive.current) return;
    if (!r.ok) { setCountsState('failed'); return; }
    setCounts(prev => ({ ...prev, ...(r.json.counts as Record<string, Counts>) }));
    setCountsState('ok');
  };
  useEffect(() => { void loadCounts([...new Set(groups.flatMap(g => g.members.map(m => m.id)))]); /* once, for the groups the window opened with */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The card to keep: the person's own choice, else the one with the most history (then an email, then the fuller, older card).
  const totals = useMemo(() => Object.fromEntries(Object.entries(counts).map(([id, c]) => [id, c.total])), [counts]);
  const keeperOf = (g: MergeGroup<T>) => {
    const chosen = picked[g.key];
    if (chosen && g.members.some(m => m.id === chosen)) return chosen;
    return suggestKeeper(g.members as unknown as Record<string, unknown>[], totals).id as string;
  };

  const openPreview = async (g: MergeGroup<T>, dupId: string) => {
    const keeperId = keeperOf(g);
    setDone(null);
    setView({ groupKey: g.key, keeperId, dupId, confirmed: false, merging: false });
    const r = await post({ action: 'preview', keeperId, dupId });
    if (!alive.current) return;
    setView(v => (v && v.keeperId === keeperId && v.dupId === dupId ? { ...v, preview: r.ok ? (r.json as unknown as Preview) : undefined, error: r.ok ? undefined : String(r.json.error ?? 'The preview could not be made.') } : v));
  };

  const doMerge = async () => {
    if (!view?.preview || view.merging) return;
    const { keeperId, dupId, groupKey, preview, confirmed } = view;
    setView({ ...view, merging: true, error: undefined });
    const r = await post({ action: 'merge', keeperId, dupId, stamp: preview.stamp, confirmed });
    if (!alive.current) return;
    if (!r.ok) {
      // A card changed since the preview: show a fresh one rather than leave an out-of-date preview on screen.
      setView(v => (v ? { ...v, merging: false, preview: r.json.code === 'CHANGED' ? undefined : v.preview, error: String(r.json.error ?? 'The merge did not go through. Nothing was changed.') } : v));
      return;
    }
    const kept = (r.json.keeper ?? {}) as Record<string, unknown>;
    onMerged(kept, dupId);
    setList(prev => prev
      .map(g => (g.key !== groupKey ? g : { ...g, members: g.members.filter(m => m.id !== dupId).map(m => (m.id === keeperId ? ({ ...m, ...kept } as T) : m)) }))
      .filter(g => g.members.length > 1));
    setView(null);
    // Said in the window itself, and to stay: a corner message that fades in three seconds reading "0 linked records moved"
    // looked like nothing had happened (first real merge, 2026-12-04).
    const moved = Number(r.json.recordsMoved ?? 0), keeperName = String(r.json.keeperName ?? 'the kept card');
    setUndo(null);
    setDone({ keeper: keeperName, moved });
    toast(moved > 0 ? `Merged into ${keeperName}: ${plural(moved, 'linked record')} moved.` : `Merged into ${keeperName}. The duplicate card is gone.`);
    void loadCounts([keeperId]);
  };

  const notDuplicates = async (g: MergeGroup<T>) => {
    setBusyGroup(g.key);
    const r = await post({ action: 'not-duplicates', ids: g.members.map(m => m.id) });
    if (!alive.current) return;
    setBusyGroup(null);
    if (!r.ok) { toast(String(r.json.error ?? 'That could not be saved.')); return; }
    setList(prev => prev.filter(x => x.key !== g.key));
    setDone(null);
    setUndo({ group: g, at: Date.now() });
  };
  const undoNotDuplicates = async () => {
    if (!undo) return;
    const g = undo.group;
    setUndo(null);
    const r = await post({ action: 'not-duplicates', ids: g.members.map(m => m.id), undo: true });
    if (!alive.current) return;
    if (!r.ok) { toast(String(r.json.error ?? 'That could not be undone.')); return; }
    setList(prev => (prev.some(x => x.key === g.key) ? prev : [g, ...prev]));
  };

  const close = () => { if (!view?.merging) onClose(); };
  const group = view ? list.find(g => g.key === view.groupKey) : undefined;
  const keeperCard = group?.members.find(m => m.id === view?.keeperId);
  const dupCard = group?.members.find(m => m.id === view?.dupId);

  return (
    <div className="overlay" onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="modal" style={{ maxWidth: 680, width: '94vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column', padding: 0 }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '18px 22px', background: '#111', color: '#fff', borderRadius: '12px 12px 0 0' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: "'Cormorant Garamond',serif", fontSize: 20, fontWeight: 700 }}>{view ? 'Preview the merge' : 'Merge duplicate contacts'}</div>
            <div style={{ fontSize: 12.5, color: 'rgba(255,255,255,.6)', marginTop: 2 }}>
              {view ? 'Nothing has changed yet' : `${plural(list.length, 'group')} to look at`}
            </div>
          </div>
          <button onClick={close} aria-label="Close" style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,.6)', fontSize: 22, cursor: 'pointer', lineHeight: 1, minWidth: 40, minHeight: 40 }}>✕</button>
        </div>

        {/* ───────── the preview ───────── */}
        {view ? (
          <>
            <div style={{ overflowY: 'auto', padding: 20, flex: 1 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, marginBottom: 14 }}>
                {[{ card: dupCard, label: 'This card goes away', tone: 'var(--k-f9fafb)', line: 'var(--k-e5e7eb)' }, { card: keeperCard, label: 'Everything moves to this card', tone: 'var(--k-fffbf2)', line: 'var(--c-warn-line)' }].map(({ card, label, tone, line }) => (
                  <div key={label} style={{ border: `1px solid ${line}`, background: tone, borderRadius: 10, padding: '10px 12px', minWidth: 0 }}>
                    <div style={S.h}>{label}</div>
                    <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>{card ? titleOf(card) : ''}</div>
                    <div style={{ ...S.muted, overflowWrap: 'anywhere' }}>{[card && nameOf(card) ? card.business_name : '', card?.email || 'no email', card?.phone || card?.cell_phone || ''].filter(Boolean).join(' · ')}</div>
                  </div>
                ))}
              </div>

              {!view.preview && !view.error && (
                <div style={{ ...S.muted, padding: '26px 0', textAlign: 'center' }} role="status">Working out exactly what will move…</div>
              )}
              {view.error && <div role="alert" style={{ ...S.warn, marginBottom: 12 }}>{view.error}</div>}

              {view.preview && (() => {
                const p = view.preview;
                return (
                  <>
                    <div style={S.box}>
                      <div style={S.h}>Moves to the kept card</div>
                      {p.recordsMoved === 0
                        ? <div style={{ fontSize: 13.5, color: 'var(--k-111)' }}>This card has no linked records. Only its details come over.</div>
                        : <>
                            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--k-111)' }}>{plural(p.recordsMoved, 'linked record')}</div>
                            <div style={{ fontSize: 13, color: 'var(--k-374151, var(--k-111))', lineHeight: 1.5, marginTop: 2 }}>{p.moves.map(m => countPhrase(m.n, m.say)).join(' · ')}</div>
                          </>}
                      {p.combined.length > 0 && (
                        <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12.5, color: 'var(--k-6b7280)', lineHeight: 1.5 }}>
                          {p.combined.map(c => <li key={c.say}>{c.say}{c.n > 1 ? ` (${c.n})` : ''}.</li>)}
                        </ul>
                      )}
                    </div>

                    <div style={S.box}>
                      <div style={S.h}>Changes on the kept card</div>
                      {p.changes.length === 0
                        ? <div style={{ fontSize: 13.5, color: 'var(--k-111)' }}>None. The kept card already has everything the other one has.</div>
                        : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {p.changes.map(c => (
                              <div key={c.label} style={{ fontSize: 13, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                                <span style={{ fontWeight: 600, color: 'var(--k-111)' }}>{c.label}: </span>
                                {c.from && <span style={{ color: 'var(--k-9ca3af)' }}>{c.from} → </span>}
                                <span style={{ color: 'var(--k-111)' }}>{c.to}</span>
                              </div>
                            ))}
                          </div>
                        )}
                    </div>

                    {p.conflicts.length > 0 && (
                      <div style={S.box}>
                        <div style={S.h}>The two cards disagree: both are kept</div>
                        <div style={{ ...S.muted, marginBottom: 6 }}>The kept card stays as it is. The other card&rsquo;s version is written into its notes under &ldquo;Also on file&rdquo;.</div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {p.conflicts.map(c => (
                            <div key={c.say + c.other} style={{ fontSize: 13, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                              <span style={{ fontWeight: 600, color: 'var(--k-111)' }}>{c.say}: </span>
                              <span style={{ color: 'var(--k-111)' }}>{c.kept}</span>
                              <span style={{ color: 'var(--k-9ca3af)' }}> stays · noted: </span>
                              <span style={{ color: 'var(--k-111)' }}>{c.other}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {p.warnings.map(w => <div key={w.kind} role="note" style={{ ...S.warn, marginBottom: 10 }}>{w.text}</div>)}
                    {p.needsConfirm && (
                      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13.5, color: 'var(--k-111)', cursor: 'pointer', padding: '4px 2px 10px', lineHeight: 1.45 }}>
                        <input type="checkbox" checked={view.confirmed} onChange={e => setView(v => (v ? { ...v, confirmed: e.target.checked } : v))} style={{ width: 20, height: 20, minHeight: 0, marginTop: 1, accentColor: '#c9922c', flexShrink: 0 }} />
                        <span>I have read the note above and want to merge these two cards.</span>
                      </label>
                    )}
                    <div style={S.muted}>The other card is deleted only after everything on it has moved. A full record of the merge is kept, so it can be put back if it turns out to be wrong.</div>
                  </>
                );
              })()}
            </div>
            <div style={{ padding: '12px 20px', borderTop: '1px solid var(--k-eee)', display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <button className="crm-btn crm-btn-ghost" style={{ minHeight: 40 }} disabled={view.merging} onClick={() => setView(null)}>← Back to the list</button>
              {view.preview
                ? <button className="crm-btn crm-btn-gold" style={{ minHeight: 40 }} disabled={view.merging || (view.preview.needsConfirm && !view.confirmed)} onClick={doMerge}>{view.merging ? 'Merging…' : 'Merge these two cards'}</button>
                : view.error && group && <button className="crm-btn crm-btn-ghost" style={{ minHeight: 40 }} onClick={() => openPreview(group, view.dupId)}>Try the preview again</button>}
            </div>
          </>
        ) : (
          /* ───────── the list of groups ───────── */
          <>
            <div style={{ overflowY: 'auto', padding: 20, flex: 1 }}>
              {done && (
                <div role="status" style={{ fontSize: 13.5, lineHeight: 1.5, background: 'var(--k-dcfce7)', border: '1px solid var(--k-166534)', borderRadius: 10, padding: '10px 12px', marginBottom: 12, color: 'var(--k-166534)', overflowWrap: 'anywhere' }}>
                  <strong>✓ Merged into {done.keeper}.</strong>{' '}
                  {done.moved > 0
                    ? `The duplicate card is gone. Its ${plural(done.moved, 'linked record')} and its details are now on the kept card.`
                    : 'The duplicate card is gone. It had no linked records, so only its details (tags, notes, address and the like) came over to the kept card.'}
                </div>
              )}
              {undo && (
                <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 13, background: 'var(--k-f9fafb)', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, padding: '8px 12px', marginBottom: 12, color: 'var(--k-111)' }}>
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>Marked as different people: {undo.group.members.map(titleOf).join(' / ')}. They will not be suggested again.</span>
                  <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ minHeight: 36, flexShrink: 0 }} onClick={undoNotDuplicates}>Undo</button>
                </div>
              )}
              {list.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 20px', color: 'var(--k-6b7280)' }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>✨</div>
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--k-111)' }}>No duplicates to look at</div>
                  <div style={{ fontSize: 13, marginTop: 4 }}>No two cards share an email, a name and company, or a name and phone number.</div>
                </div>
              ) : (
                <>
                  <p style={{ fontSize: 13, color: 'var(--k-6b7280)', marginTop: 0, marginBottom: 14, lineHeight: 1.5 }}>
                    Choose the card to keep, then preview. The preview shows exactly what would move, and nothing changes until you press Merge there. &ldquo;Possible&rdquo; groups share only a name or a company, so look before deciding. Two people on one office line are never grouped.
                  </p>
                  {countsState === 'failed' && <div role="alert" style={{ ...S.warn, marginBottom: 12 }}>The linked-record counts could not be loaded. You can still preview a merge: the preview counts for itself.</div>}
                  {list.map(g => {
                    const keepId = keeperOf(g);
                    return (
                      <div key={g.key} style={S.box}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
                          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--k-111)', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                            <span style={{ overflowWrap: 'anywhere' }}>{titleOf(g.members[0])}</span>
                            <span style={{ ...S.chip, flexShrink: 1, minWidth: 0, lineHeight: 1.5, background: g.strong ? 'var(--k-dcfce7)' : 'var(--k-eef2f7)', color: g.strong ? 'var(--k-166534)' : 'var(--k-475569)' }}>{g.strong ? MATCH_REASON[g.kind] : `possible: ${MATCH_REASON[g.kind]}`}</span>
                          </div>
                          <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ flexShrink: 0, minHeight: 36 }} disabled={busyGroup === g.key} onClick={() => notDuplicates(g)} title="These are different people: do not suggest this group again">
                            {busyGroup === g.key ? 'Saving…' : 'Not duplicates'}
                          </button>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {g.members.map(m => {
                            const keep = keepId === m.id;
                            const c = counts[m.id];
                            return (
                              <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 8, flexWrap: 'wrap', background: keep ? 'var(--k-fffbf2)' : 'var(--k-f9fafb)', border: `1px solid ${keep ? 'var(--c-warn-line)' : 'var(--k-f1f5f9)'}` }}>
                                <label style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 240px', minWidth: 0, cursor: 'pointer' }}>
                                  <input type="radio" name={`keep-${g.key}`} checked={keep} onChange={() => setPicked(prev => ({ ...prev, [g.key]: m.id }))} style={{ accentColor: '#c9922c', flexShrink: 0, width: 18, height: 18, minHeight: 0 }} aria-label={`Keep ${titleOf(m)}`} />
                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-111)', overflowWrap: 'anywhere' }}>
                                      {titleOf(m)}{nameOf(m) && m.business_name ? ` · ${m.business_name}` : ''}
                                    </div>
                                    <div style={{ fontSize: 12, color: 'var(--k-6b7280)', overflowWrap: 'anywhere' }}>
                                      {[m.email || 'no email', m.phone || m.cell_phone || 'no phone', m.type].filter(Boolean).join(' · ')}
                                    </div>
                                    <div style={{ fontSize: 12, color: 'var(--k-6b7280)', marginTop: 2 }} title={c?.lines.map(l => countPhrase(l.n, l.say)).join(' · ')}>
                                      {c ? (c.total === 0 ? 'no linked records' : `${plural(c.total, 'linked record')}${c.lines.length ? `: ${c.lines.slice(0, 3).map(l => countPhrase(l.n, l.say)).join(', ')}${c.lines.length > 3 ? '…' : ''}` : ''}`) : countsState === 'loading' ? 'counting linked records…' : ''}
                                      {m.unsubscribed_at ? ' · unsubscribed' : ''}{m.lead_hold ? ' · new lead on hold' : ''}
                                    </div>
                                  </div>
                                </label>
                                {keep
                                  ? <span style={{ ...S.chip, color: 'var(--k-92400e)', background: 'var(--k-fef3c7)' }}>keep</span>
                                  : <button className="crm-btn crm-btn-ghost crm-btn-sm" style={{ flexShrink: 0, minHeight: 36 }} onClick={() => openPreview(g, m.id)}>Preview merge →</button>}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
            <div style={{ padding: '12px 20px', borderTop: '1px solid var(--k-eee)', display: 'flex', justifyContent: 'flex-end' }}>
              <button className="crm-btn crm-btn-ghost" style={{ minHeight: 40 }} onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
