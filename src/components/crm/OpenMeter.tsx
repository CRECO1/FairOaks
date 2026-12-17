'use client';

import React from 'react';
import { whenShort, initials, colorFor } from './mail-format';

// How opens look on Emails → Sent: a ring on each row of the list, and a "who opened it" box on the open email.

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
 * Who opened this email, on the open message. `people` is one entry per tracked copy. `shared` is set when the email went to
 * several addresses as ONE message, so an open can't be pinned on any one of them.
 */
export function OpensBox({ people, shared, isMobile }: { people: OpenPerson[]; shared?: boolean; isMobile: boolean }) {
  if (!people.length) return null;
  const total = people.length, opened = people.filter(x => x.opened).length;
  const opens = people.reduce((n, x) => n + (x.opened ? Math.max(x.opens, 1) : 0), 0);
  const last = people.map(x => x.last).filter((x): x is string => !!x).sort().pop() ?? null;
  const color = opened ? colorOf(opened, total) : 'var(--k-9ca3af)';
  const headline = !opened ? 'Not opened yet'
    : total === 1 ? `Opened ${opens === 1 ? 'once' : `${opens} times`}`
    : opened === total ? `Opened by all ${total}` : `Opened by ${opened} of ${total}`;
  const sub = [total > 1 && opened ? `${opens} ${opens === 1 ? 'open' : 'opens'} in total` : '', last ? `Last opened ${whenShort(new Date(last).getTime())}` : '', shared && opened ? 'sent as one email, so we can’t tell which person' : ''].filter(Boolean).join(' · ');
  return (
    <div style={{ marginBottom: 14, border: '1px solid var(--k-e5e7eb)', borderRadius: 14, background: 'var(--k-fafafa)', overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: isMobile ? '12px' : '12px 16px' }}>
        <Ring size={58} stroke={6} part={opened ? (total === 1 ? 1 : opened / total) : 0} color={color}>
          <span style={{ ...NUM, fontSize: 15, fontWeight: 700, color: opened ? 'var(--k-111)' : 'var(--k-9ca3af)' }}>{!opened ? '–' : total === 1 ? (opens > 999 ? '999+' : opens) : `${Math.round((opened / total) * 100)}%`}</span>
        </Ring>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--k-111)' }}>{headline}</div>
          {sub && <div style={{ ...NUM, fontSize: 12, color: 'var(--k-6b7280)', marginTop: 2 }}>{sub}</div>}
        </div>
      </div>
      {total > 1 && people.map(x => (
        <div key={x.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: isMobile ? '9px 12px' : '9px 16px', borderTop: '1px solid var(--k-e5e7eb)', background: 'var(--k-fff)' }}>
          <span aria-hidden="true" style={{ width: 28, height: 28, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10.5, fontWeight: 700, color: '#fff', background: colorFor(x.email || x.name), opacity: x.opened ? 1 : .45 }}>{initials(x.name || x.email)}</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--k-111)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.name || x.email}</div>
            {x.name && <div style={{ fontSize: 11.5, color: 'var(--k-9ca3af)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.email}</div>}
          </div>
          {x.opened ? (
            <div style={{ ...NUM, textAlign: 'right', flexShrink: 0 }}>
              <span style={{ display: 'inline-block', padding: '2px 9px', borderRadius: 999, fontSize: 12, fontWeight: 700, background: 'var(--k-dcfce7)', color: 'var(--k-15803d)' }}>{Math.max(x.opens, 1)} {Math.max(x.opens, 1) === 1 ? 'open' : 'opens'}</span>
              {x.last && <div style={{ fontSize: 11, color: 'var(--k-9ca3af)', marginTop: 3 }}>{whenShort(new Date(x.last).getTime())}</div>}
            </div>
          ) : <span style={{ flexShrink: 0, padding: '2px 9px', borderRadius: 999, fontSize: 12, fontWeight: 600, background: 'var(--k-f3f4f6)', color: 'var(--k-9ca3af)' }}>Not opened</span>}
        </div>
      ))}
    </div>
  );
}
