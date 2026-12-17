'use client';

import React, { useState } from 'react';
import { whenShort } from './mail-format';

// How opens look on Emails → Sent: a ring on each row of the list, and a small "who opened it" line on the open email.

const NUM: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' };
const GREEN = 'var(--k-16a34a)', GOLD = '#c9922c', TRACK = 'var(--k-f3f4f6)';
const colorOf = (opened: number, total: number) => (opened >= total ? GREEN : GOLD);

function Ring({ size, stroke, part, color, children }: { size: number; stroke: number; part: number; color: string; children: React.ReactNode }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)', display: 'block' }} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} style={{ stroke: TRACK }} />
        {part > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap={part < 1 ? 'round' : 'butt'} strokeDasharray={`${c * Math.min(1, part)} ${c}`} style={{ stroke: color }} />}
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{children}</div>
    </div>
  );
}

/**
 * The open rate of one sent email, for a list row. One person: how many times they opened it. Several people: what share of
 * them opened it. Nobody yet: an empty ring.
 */
export function OpenBadge({ opened, total, opens, title }: { opened: number; total: number; opens: number; title?: string }) {
  const none = opened === 0, many = total > 1;
  const color = none ? 'var(--k-9ca3af)' : colorOf(opened, total);
  const times = Math.max(opens, 1);
  const inside = none ? '–' : many ? `${Math.round((opened / total) * 100)}%` : times > 999 ? '999+' : String(times);
  const label = many ? `${opened} of ${total}` : none ? 'unopened' : times === 1 ? 'open' : 'opens';
  return (
    <div title={title} role="img" aria-label={many ? `${opened} of ${total} opened` : none ? 'Not opened' : `Opened ${times} ${times === 1 ? 'time' : 'times'}`}
      style={{ width: 58, flexShrink: 0, alignSelf: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
      <Ring size={42} stroke={4} part={none ? 0 : many ? opened / total : 1} color={color}>
        <span style={{ ...NUM, fontSize: inside.length > 3 ? 10.5 : inside.length > 2 ? 11.5 : 14, fontWeight: 700, color: none ? 'var(--k-9ca3af)' : 'var(--k-111)', letterSpacing: inside.length > 3 ? -.3 : 0 }}>{inside}</span>
      </Ring>
      <span style={{ ...NUM, fontSize: 10, fontWeight: 600, color: none ? 'var(--k-9ca3af)' : 'var(--k-6b7280)', whiteSpace: 'nowrap', lineHeight: '13px' }}>{label}</span>
    </div>
  );
}

export type OpenPerson = { key: string; name: string; email: string; opened: boolean; opens: number; last: string | null };

/**
 * Who opened this email: one small line under the "to" line of the open message, with each person behind a tap. `people` is
 * one entry per tracked copy. `shared` is set when the email went to several addresses as ONE message, so an open can't be
 * pinned on any one of them.
 */
export function OpensBox({ people, shared, isMobile }: { people: OpenPerson[]; shared?: boolean; isMobile: boolean }) {
  const [show, setShow] = useState(false);
  if (!people.length) return null;
  const total = people.length, opened = people.filter(x => x.opened).length;
  const opens = people.reduce((n, x) => n + (x.opened ? Math.max(x.opens, 1) : 0), 0);
  const last = people.map(x => x.last).filter((x): x is string => !!x).sort().pop() ?? null;
  const color = opened ? colorOf(opened, total) : 'var(--k-9ca3af)';
  const headline = !opened ? 'Not opened yet'
    : total === 1 ? `Opened ${opens === 1 ? 'once' : `${opens} times`}`
    : opened === total ? `Opened by all ${total}` : `Opened by ${opened} of ${total}`;
  const many = total > 1;
  const line: React.CSSProperties = { ...NUM, display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', marginTop: 5, padding: 0, background: 'none', border: 'none', textAlign: 'left', fontFamily: "'DM Sans',sans-serif", fontSize: 12, lineHeight: '16px', color: 'var(--k-6b7280)', minHeight: many && isMobile ? 32 : undefined };
  const inner = <>
    <Ring size={16} stroke={2.5} part={opened ? (total === 1 ? 1 : opened / total) : 0} color={color}>{null}</Ring>
    <span style={{ minWidth: 0 }}>
      <b style={{ fontWeight: 600, color: opened ? 'var(--k-15803d)' : 'var(--k-9ca3af)' }}>{headline}</b>
      {last && ` · ${whenShort(new Date(last).getTime())}`}
      {shared && opened > 0 && ' · one email to several people'}
      {many && <span aria-hidden="true" style={{ fontSize: 10, marginLeft: 4 }}>{show ? '▴' : '▾'}</span>}
    </span>
  </>;
  return (
    <div>
      {many
        ? <button type="button" onClick={() => setShow(v => !v)} aria-expanded={show} title="See who opened it" style={{ ...line, cursor: 'pointer' }}>{inner}</button>
        : <div style={line}>{inner}</div>}
      {many && show && (
        <div style={{ display: 'grid', gap: 3, margin: '3px 0 2px 22px' }}>
          {people.map(x => (
            <div key={x.key} style={{ ...NUM, fontSize: 12, color: 'var(--k-6b7280)', overflowWrap: 'anywhere' }}>
              <span style={{ fontWeight: 600, color: 'var(--k-374151)' }}>{x.name || x.email}</span>
              {x.opened ? ` · ${Math.max(x.opens, 1)} ${Math.max(x.opens, 1) === 1 ? 'open' : 'opens'}${x.last ? ` · ${whenShort(new Date(x.last).getTime())}` : ''}` : ' · not opened'}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
