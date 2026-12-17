'use client';

import React, { useState } from 'react';
import { chicagoFormat } from '@/lib/chicago-time';
import { bounceTone } from '@/lib/campaign-delivery';

// How opens and open rates look, in one place: Campaigns and Action Plans (list rate + History tab).

const rateColor = (rate: number) => (rate >= 40 ? 'var(--k-16a34a)' : rate >= 20 ? '#c9922c' : '#ef4444');
const APPLE_NOTE = 'Apple Mail opens every email it delivers, so opens overstate real reads.';
const FONT = "'DM Sans',sans-serif";
const LABEL: React.CSSProperties = { fontSize: 10.5, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--k-9ca3af)', fontWeight: 600 };
const NUM: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' };

/** The open rate on a campaign or plan row: the percentage over a thin bar, with one quiet line under it. */
export function OpenRate({ rate, sub, title = APPLE_NOTE, width = 92 }: { rate: number; sub?: React.ReactNode; title?: string; width?: number }) {
  return (
    <div title={title} style={{ display: 'inline-block', width, textAlign: 'right' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'flex-end', gap: 4 }}>
        <span style={{ ...NUM, fontSize: 16, fontWeight: 700, color: rateColor(rate), lineHeight: 1.1 }}>{rate}%</span>
        <span style={{ fontSize: 11, color: 'var(--k-6b7280)' }}>opened</span>
      </div>
      <div style={{ height: 4, borderRadius: 4, background: 'var(--k-f3f4f6)', overflow: 'hidden', marginTop: 4 }}>
        <div style={{ height: '100%', width: `${Math.min(100, Math.max(0, rate))}%`, borderRadius: 4, background: rateColor(rate) }} />
      </div>
      {sub != null && <div style={{ ...NUM, fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 4, whiteSpace: 'nowrap' }}>{sub}</div>}
    </div>
  );
}

export interface SummaryStat { label: string; value: React.ReactNode; sub?: string }

/** Top of a History tab: the open rate as a ring, the other figures beside it, delivery problems as a line underneath. */
export function OpensSummary({ opened, tracked, stats, bounced = 0, bounceRate = null, held = 0, failed = 0, onSeeHeld, isMobile }: {
  opened: number; tracked: number; stats: SummaryStat[];
  bounced?: number; bounceRate?: number | null; held?: number; failed?: number;
  onSeeHeld?: () => void; isMobile: boolean;
}) {
  const rate = tracked > 0 ? Math.min(100, Math.round((opened / tracked) * 100)) : 0;
  const size = 116, stroke = 10, r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const tone = bounceTone(bounceRate);
  const chip = (bg: string, color: string): React.CSSProperties => ({ ...NUM, fontSize: 12, fontWeight: 600, padding: '5px 10px', borderRadius: 999, background: bg, color, border: 'none', fontFamily: FONT, display: 'inline-flex', alignItems: 'center', boxSizing: 'border-box', ...(isMobile ? { minHeight: 40 } : {}) });
  return (
    <div style={{ background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 16, padding: isMobile ? 16 : '18px 22px', marginBottom: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexDirection: isMobile ? 'column' : 'row', gap: isMobile ? 16 : 26 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexShrink: 0 }}>
          <div style={{ position: 'relative', width: size, height: size }} role="img" aria-label={`Open rate ${rate}%`}>
            <svg width={size} height={size} style={{ transform: 'rotate(-90deg)', display: 'block' }} aria-hidden="true">
              <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} style={{ stroke: 'var(--k-f3f4f6)' }} />
              {rate > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(c * rate) / 100} ${c}`} style={{ stroke: rateColor(rate) }} />}
            </svg>
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
              <div style={{ ...NUM, fontSize: 30, fontWeight: 700, color: 'var(--k-111)', lineHeight: 1 }}>{rate}<span style={{ fontSize: 16, fontWeight: 600 }}>%</span></div>
              <div style={{ ...LABEL, fontSize: 9.5, marginTop: 3 }}>Open rate</div>
            </div>
          </div>
          <div>
            <div style={{ ...NUM, fontSize: 15, fontWeight: 700, color: 'var(--k-111)' }}>{opened} of {tracked}</div>
            <div style={{ fontSize: 12.5, color: 'var(--k-6b7280)', marginTop: 2 }}>emails opened</div>
          </div>
        </div>
        <div style={{ flex: 1, alignSelf: 'stretch', minWidth: 0, display: 'grid', gridTemplateColumns: `repeat(${isMobile ? 2 : stats.length}, minmax(0, 1fr))`, gap: 8, alignContent: 'center' }}>
          {stats.map((s, i) => (
            <div key={s.label} style={{ background: 'var(--k-fafafa)', borderRadius: 12, padding: '12px 12px 11px', ...(isMobile && stats.length % 2 && i === stats.length - 1 ? { gridColumn: 'span 2' } : {}) }}>
              <div style={LABEL}>{s.label}</div>
              <div style={{ ...NUM, fontSize: 23, fontWeight: 700, color: 'var(--k-111)', marginTop: 4, lineHeight: 1.1 }}>{s.value}</div>
              {s.sub && <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 3 }}>{s.sub}</div>}
            </div>
          ))}
        </div>
      </div>
      {(bounced > 0 || held > 0 || failed > 0) && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 14 }}>
          {bounced > 0 && <span style={tone === 'bad' ? chip('var(--k-fff5f5)', 'var(--k-dc2626)') : chip('var(--k-f3f4f6)', 'var(--k-6b7280)')}>{bounced} bounced ({bounceRate ?? 0}%)</span>}
          {held > 0 && (onSeeHeld
            ? <button type="button" onClick={onSeeHeld} title="See who was held back and why" style={{ ...chip('var(--k-fffbf2)', 'var(--k-92400e)'), cursor: 'pointer' }}>{held} held back · see who</button>
            : <span style={chip('var(--k-fffbf2)', 'var(--k-92400e)')}>{held} held back</span>)}
          {failed > 0 && <span style={chip('var(--k-fff5f5)', 'var(--k-dc2626)')}>{failed} failed</span>}
        </div>
      )}
      <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 12, textAlign: isMobile ? 'center' : 'left' }}>{APPLE_NOTE}</div>
    </div>
  );
}

export interface OpenRowData {
  id: string; name: string; sub?: string | null; error?: string | null;
  status: string; type: string; tracked: boolean;
  openedAt?: string | null; lastOpenAt?: string | null; openCount?: number | null; sentAt: string;
  /** Every logged open, newest first. Leave out where there is no per-open log (Action Plans): the row then doesn't expand. */
  times?: string[];
}

type Filter = 'all' | 'opened' | 'unopened';
export type OpenSort = 'opens' | 'latest';

const day = (iso: string) => chicagoFormat(new Date(iso), { month: 'short', day: 'numeric' });
const clock = (iso: string) => chicagoFormat(new Date(iso), { hour: 'numeric', minute: '2-digit' });

/** Who opened it. `rows` arrive already sorted; this filters, searches and draws them. */
export function WhoOpened({ rows, sort, onSort, isMobile }: { rows: OpenRowData[]; sort: OpenSort; onSort: (s: OpenSort) => void; isMobile: boolean }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [shownIds, setShownIds] = useState<Record<string, boolean>>({});

  const isSentEmail = (x: OpenRowData) => x.status === 'sent' && x.type === 'email';
  const isOpened = (x: OpenRowData) => isSentEmail(x) && !!x.openedAt;
  const isUnopened = (x: OpenRowData) => isSentEmail(x) && !x.openedAt && x.tracked;
  const counts: Record<Filter, number> = { all: rows.length, opened: rows.filter(isOpened).length, unopened: rows.filter(isUnopened).length };
  const needle = q.trim().toLowerCase();
  const visible = rows.filter(x => (filter === 'all' || (filter === 'opened' ? isOpened(x) : isUnopened(x)))
    && (!needle || `${x.name} ${x.sub ?? ''}`.toLowerCase().includes(needle)));

  const cols = isMobile ? '34px minmax(0,1fr) auto' : '34px minmax(0,1fr) 64px 120px 58px 14px';
  const seg = (on: boolean): React.CSSProperties => ({ border: 'none', borderRadius: 8, padding: isMobile ? '9px 10px' : '6px 12px', fontSize: 12.5, fontWeight: 600, fontFamily: FONT, cursor: 'pointer', whiteSpace: 'nowrap', background: on ? 'var(--k-fff)' : 'transparent', color: on ? 'var(--k-111)' : 'var(--k-6b7280)', boxShadow: on ? '0 1px 2px rgba(0,0,0,.08)' : 'none' });
  const group: React.CSSProperties = { display: 'flex', gap: 2, padding: 3, borderRadius: 10, background: 'var(--k-f3f4f6)' };

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <div style={group}>
          {([['all', 'All'], ['opened', 'Opened'], ['unopened', 'Not opened']] as [Filter, string][]).map(([v, l]) => (
            <button key={v} type="button" aria-pressed={filter === v} onClick={() => setFilter(v)} style={seg(filter === v)}>
              {l} <span style={{ ...NUM, fontWeight: 500, color: 'var(--k-9ca3af)' }}>{counts[v]}</span>
            </button>
          ))}
        </div>
        {filter !== 'unopened' && (
          <div style={group}>
            {([['opens', 'Most opens'], ['latest', 'Latest open']] as [OpenSort, string][]).map(([v, l]) => (
              <button key={v} type="button" aria-pressed={sort === v} onClick={() => onSort(v)} style={seg(sort === v)}>{l}</button>
            ))}
          </div>
        )}
        {rows.length > 8 && (
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search name or company" aria-label="Search name or company"
            style={{ flex: isMobile ? '1 1 100%' : '1 1 170px', maxWidth: isMobile ? undefined : 260, minWidth: 0, marginLeft: isMobile ? 0 : 'auto', padding: '8px 11px', border: '1px solid var(--k-e5e7eb)', borderRadius: 10, fontSize: isMobile ? 16 : 13, fontFamily: FONT, background: 'var(--k-fff)', color: 'var(--k-111)' }} />
        )}
      </div>

      <div style={{ background: 'var(--k-fff)', border: '1px solid var(--k-e5e7eb)', borderRadius: 14, overflow: 'hidden' }}>
        {!isMobile && visible.length > 0 && (
          <div style={{ display: 'grid', gridTemplateColumns: cols, gap: 12, padding: '9px 16px', background: 'var(--k-fafafa)', borderBottom: '1px solid var(--k-e5e7eb)' }}>
            <span />
            <span style={LABEL}>Contact</span>
            <span style={{ ...LABEL, textAlign: 'center' }}>Opens</span>
            <span style={LABEL}>Last opened</span>
            <span style={{ ...LABEL, textAlign: 'right' }}>Sent</span>
            <span />
          </div>
        )}
        {visible.length === 0 && (
          <div style={{ padding: '32px 16px', textAlign: 'center', fontSize: 13, color: 'var(--k-9ca3af)' }}>
            {needle ? 'No one matches that search.' : filter === 'opened' ? 'No opens yet.' : filter === 'unopened' ? 'Everyone has opened it.' : 'No sends yet.'}
          </div>
        )}
        {visible.map((x, i) => {
          const opened = isOpened(x), failed = x.status === 'failed';
          const times = x.times ?? [];
          const count = Math.max(x.openCount ?? 0, times.length, opened ? 1 : 0);
          const canExpand = opened && x.times !== undefined;
          const shown = canExpand && !!shownIds[x.id];
          const at = opened ? (x.lastOpenAt ?? x.openedAt!) : null;
          const state = failed ? 'Failed' : x.status === 'skipped' ? 'Skipped' : isUnopened(x) ? 'Not opened' : 'Sent';
          const toggle = () => setShownIds(o => ({ ...o, [x.id]: !o[x.id] }));
          const pill = opened
            ? <span style={{ ...NUM, display: 'inline-block', minWidth: 30, padding: '3px 8px', borderRadius: 999, textAlign: 'center', fontSize: 12.5, fontWeight: 700, background: 'var(--k-dcfce7)', color: 'var(--k-15803d)' }}>{count}</span>
            : <span style={{ fontSize: 12.5, color: 'var(--k-9ca3af)' }}>–</span>;
          return (
            <div key={x.id} style={{ borderTop: i ? '1px solid var(--k-f3f4f6)' : 'none' }}>
              <div
                {...(canExpand ? { role: 'button', tabIndex: 0, 'aria-expanded': shown, title: 'Show every time this was opened', onClick: toggle,
                  onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } } : {})}
                style={{ display: 'grid', gridTemplateColumns: cols, gap: 12, alignItems: 'center', padding: isMobile ? '11px 12px' : '10px 16px', minHeight: 54, boxSizing: 'border-box', cursor: canExpand ? 'pointer' : 'default', background: shown ? 'var(--k-f9fafb)' : 'transparent' }}>
                <div style={{ width: 34, height: 34, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 700, background: opened ? 'var(--k-dcfce7)' : failed ? 'var(--k-fff5f5)' : 'var(--k-f3f4f6)', color: opened ? 'var(--k-15803d)' : failed ? 'var(--k-dc2626)' : 'var(--k-9ca3af)' }}>
                  {(x.name[0] ?? '?').toUpperCase()}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600, color: opened ? 'var(--k-111)' : 'var(--k-374151)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.name}</div>
                  {x.sub && <div style={{ fontSize: 11.5, color: 'var(--k-9ca3af)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.sub}</div>}
                  {failed && x.error && <div title={x.error} style={{ fontSize: 11.5, color: 'var(--k-dc2626)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.error}</div>}
                </div>
                {isMobile ? (
                  <div style={{ textAlign: 'right' }}>
                    {opened ? <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 5 }}>{pill}{canExpand && <span aria-hidden="true" style={{ fontSize: 10, color: 'var(--k-9ca3af)' }}>{shown ? '▴' : '▾'}</span>}</div>
                      <div style={{ ...NUM, fontSize: 11, color: 'var(--k-6b7280)', marginTop: 3 }}>{day(at!)}, {clock(at!)}</div>
                    </> : <>
                      <div style={{ fontSize: 12, fontWeight: failed ? 600 : 500, color: failed ? 'var(--k-dc2626)' : 'var(--k-9ca3af)' }}>{state}</div>
                      <div style={{ ...NUM, fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 3 }}>Sent {day(x.sentAt)}</div>
                    </>}
                  </div>
                ) : <>
                  <div style={{ textAlign: 'center' }}>{pill}</div>
                  {opened
                    ? <div style={{ ...NUM, lineHeight: 1.3 }}>
                        <div style={{ fontSize: 12.5, color: 'var(--k-374151)', fontWeight: 500 }}>{day(at!)}</div>
                        <div style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>{clock(at!)}</div>
                      </div>
                    : <div style={{ fontSize: 12.5, fontWeight: failed ? 600 : 400, color: failed ? 'var(--k-dc2626)' : 'var(--k-9ca3af)' }}>{state}</div>}
                  <div style={{ ...NUM, fontSize: 12.5, color: 'var(--k-6b7280)', textAlign: 'right' }}>{day(x.sentAt)}</div>
                  <span aria-hidden="true" style={{ fontSize: 10, color: 'var(--k-9ca3af)', textAlign: 'right' }}>{canExpand ? (shown ? '▴' : '▾') : ''}</span>
                </>}
              </div>
              {shown && (
                <div style={{ background: 'var(--k-f9fafb)', padding: isMobile ? '0 12px 12px 58px' : '0 16px 14px 62px' }}>
                  <div style={{ fontSize: 11, color: 'var(--k-6b7280)', marginBottom: 8 }}>{times.length > 1 ? `${times.length} opens` : 'Opened'} · Central time · newest first{(x.openCount ?? 0) > times.length ? ` · ${x.openCount} counted, ${times.length} have a logged time` : ''}</div>
                  {times.length === 0 ? <div style={{ fontSize: 12, color: 'var(--k-6b7280)' }}>No individual times were logged for this one.</div> : (
                    <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 7 }}>
                      {times.map((t, n) => (
                        <li key={t + n} style={{ ...NUM, display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--k-374151)' }}>
                          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: n === times.length - 1 ? 'transparent' : 'var(--k-16a34a)', border: '1.5px solid var(--k-16a34a)', boxSizing: 'border-box', flexShrink: 0 }} />
                          <span style={{ fontWeight: 600 }}>{chicagoFormat(new Date(t), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</span>
                          <span style={{ color: 'var(--k-6b7280)' }}>{chicagoFormat(new Date(t), { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
                          {n === times.length - 1 && <span style={{ fontSize: 11, color: 'var(--k-9ca3af)' }}>first open</span>}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
