'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { repeatSentence, repeatWhen, type RepeatInfo } from '@/lib/send-threading';

// The repeat warning: "Derek, Nathan and Joe already got this email from you at 6:11 PM (2 minutes ago)."
// Built so a stray or doubled click can never answer it "yes":
//   · "Don't send" is the big button, has the focus (so Enter and Space mean no), and on a phone sits where Send was;
//   · "Send again" is a separate, plainer button on the other side;
//   · neither button reacts for the first 0.6 s, so the click that opened the box cannot also close it;
//   · Escape and a click outside mean "Don't send".
// Usage:  if (!(await repeatDialog(info))) return;

type Opts = {
  /** A display name for an address, when the screen knows one. */
  names?: (email: string) => string | undefined;
  /** The label of the "yes" button: "Send again" (default) or "Schedule anyway". */
  again?: string;
};
const ARM_MS = 600;

function Dialog({ info, opts, done }: { info: RepeatInfo; opts: Opts; done: (ok: boolean) => void }) {
  const noRef = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);
  const [now] = useState(() => Date.now());
  useEffect(() => {
    noRef.current?.focus();
    const t = setTimeout(() => setArmed(true), ARM_MS);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') done(false); };
    window.addEventListener('keydown', onKey);
    return () => { clearTimeout(t); window.removeEventListener('keydown', onKey); };
  }, [done]);
  const mobile = typeof window !== 'undefined' && window.innerWidth < 768;
  const name = (e: string) => opts.names?.(e) || e;
  const line = repeatSentence(info, now, name);
  const font = "'DM Sans',sans-serif";
  const btn: React.CSSProperties = { minHeight: mobile ? 48 : 40, padding: '0 18px', borderRadius: 10, fontSize: 14.5, fontWeight: 700, cursor: armed ? 'pointer' : 'default', fontFamily: font, opacity: armed ? 1 : 0.55, transition: 'opacity .15s' };
  const no = <button ref={noRef} type="button" onClick={() => { if (armed) done(false); }} style={{ ...btn, border: 'none', background: '#111', color: '#fff', ...(mobile ? { width: '100%' } : { minWidth: 130 }) }}>Don’t send</button>;
  const yes = <button type="button" onClick={() => { if (armed) done(true); }} style={{ ...btn, border: '1px solid #d1d5db', background: '#fff', color: '#374151', fontWeight: 600 }}>{opts.again ?? 'Send again'}</button>;
  return (
    <div role="alertdialog" aria-modal="true" aria-label={`Already sent. ${line}`} onClick={() => { if (armed) done(false); }}
      style={{ position: 'fixed', inset: 0, zIndex: 3000, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: mobile ? 'flex-end' : 'center', justifyContent: 'center' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: '#fff', color: '#111', width: '100%', maxWidth: 440, borderRadius: mobile ? '16px 16px 0 0' : 14, padding: '20px 20px calc(18px + env(safe-area-inset-bottom))', boxShadow: '0 20px 60px rgba(0,0,0,.3)', fontFamily: font }}>
        <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: '.06em', textTransform: 'uppercase', color: '#b45309', marginBottom: 6 }}>Already sent</div>
        <div style={{ fontSize: 15.5, fontWeight: 600, lineHeight: 1.45 }}>{line}</div>
        {info.who.length > 1 && (
          <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: '8px 12px', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, maxHeight: 160, overflowY: 'auto' }}>
            {info.who.map(w => (
              <li key={w.email} style={{ display: 'flex', gap: 10, justifyContent: 'space-between', fontSize: 13.5, lineHeight: 1.7, color: '#374151' }}>
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name(w.email)}</span>
                <span style={{ flexShrink: 0, color: '#6b7280' }}>{repeatWhen(w.at, now)}</span>
              </li>
            ))}
          </ul>
        )}
        <div style={{ fontSize: 13.5, lineHeight: 1.5, color: '#4b5563', margin: '12px 0 18px' }}>
          {info.exact ? 'It is the same email, word for word.' : 'The wording is mostly the same.'} Sending it again gives {info.who.length === 1 ? 'them' : 'each of them'} a second copy.
        </div>
        {mobile
          ? <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}><div>{yes}</div>{no}</div>
          : <div style={{ display: 'flex', gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>{yes}{no}</div>}
      </div>
    </div>
  );
}

/** Shows the warning; resolves true only when the person pressed "Send again". */
export function repeatDialog(info: RepeatInfo, opts: Opts = {}): Promise<boolean> {
  return new Promise(resolve => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let settled = false;
    const done = (ok: boolean) => { if (settled) return; settled = true; root.unmount(); host.remove(); resolve(ok); };
    root.render(<Dialog info={info} opts={opts} done={done} />);
  });
}

/**
 * Ask the server whether these people already got this email (POST /api/gmail/send-check). Never throws and never holds Send up for
 * long: after `ms` it answers "nothing found" and the send pipeline, which runs the same check, decides.
 */
export async function checkRepeat(accessToken: string | undefined, msg: { to: string; cc?: string; bcc?: string; subject: string; body: string }, ms = 2500): Promise<RepeatInfo | null> {
  if (!msg.to.trim() && !(msg.cc ?? '').trim() && !(msg.bcc ?? '').trim()) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch('/api/gmail/send-check', {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
      body: JSON.stringify(msg),
    });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null) as { repeat?: RepeatInfo | null } | null;
    return j?.repeat && Array.isArray(j.repeat.who) && j.repeat.who.length && typeof j.repeat.token === 'string' ? j.repeat : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * The server would not send (or schedule) because of the saved draft the email was written in: another window already sent it, is
 * sending it, changed it or discarded it (lib/draft-guard-server.ts claimForSend). The email window turns this into its note with the choices.
 */
export type DraftRefusal = { code: 'DRAFT_CHANGED' | 'DRAFT_GONE' | 'DRAFT_SENT' | 'DRAFT_SENDING' | 'DRAFT_UNKNOWN'; error?: string; at?: string; how?: string; rev?: number };
/** Reads that refusal out of a send or schedule response, or null when the response is about something else. */
export function draftRefusal(json: unknown): DraftRefusal | null {
  const j = json as { code?: unknown; error?: unknown; at?: unknown; how?: unknown; rev?: unknown } | null;
  if (!j || typeof j.code !== 'string' || !['DRAFT_CHANGED', 'DRAFT_GONE', 'DRAFT_SENT', 'DRAFT_SENDING', 'DRAFT_UNKNOWN'].includes(j.code)) return null;
  return { code: j.code as DraftRefusal['code'], error: typeof j.error === 'string' ? j.error : undefined, at: typeof j.at === 'string' ? j.at : undefined, how: typeof j.how === 'string' ? j.how : undefined, rev: typeof j.rev === 'number' ? j.rev : undefined };
}

/**
 * What the email window hands its host when it sends: `confirmRepeat` = the person answered the repeat warning with "Send again";
 * `draft` = the saved draft this email was written in and the version of it the window holds. The host passes both on in the request
 * (as confirmRepeat, draftKey, draftRev). What it hands back: { repeat } or { draft } when the server refused for that reason (and the
 * host shows no "Send failed"), nothing otherwise.
 */
export type SendOpts = { confirmRepeat?: string; draft?: { key: string; rev: number } };
export type SendResult = { repeat?: RepeatInfo; draft?: DraftRefusal } | void;
/** The two request fields for `opts.draft`, to spread into a send or schedule request. */
export const draftFields = (opts?: SendOpts): { draftKey?: string; draftRev?: number } => (opts?.draft ? { draftKey: opts.draft.key, draftRev: opts.draft.rev } : {});
