// The browser's half of the sign-in check-in (server: /api/crm/session-checkin). The CRM calls this when it opens and every few
// minutes while it is in use. It tells the server "this sign-in is open here", and it is how a paused or signed-out login finds out.
import { CHECKIN_EVERY_MS, isPlainRefusal, sessionIdFromToken } from '@/lib/login-rules';

/**
 *  ok      - checked in
 *  paused  - the owner paused this login: sign this browser out and say so
 *  ended   - the server refused the token. That is ALSO what a token that simply ran out looks like, so the caller must ask the
 *            sign-in system itself before signing anyone out (see confirmEnded below)
 *  skipped - nothing to do, too soon since the last one, or the server could not be reached: never a reason to sign anyone out
 */
export type CheckIn = 'ok' | 'paused' | 'ended' | 'skipped';

let lastSession = '';
let lastAt = 0;
let busy = false;

export async function checkInSession(token: string | null | undefined, force = false): Promise<CheckIn> {
  if (!token || busy) return 'skipped';
  const sid = sessionIdFromToken(token) ?? '';
  const now = Date.now();
  if (!force && sid === lastSession && now - lastAt < CHECKIN_EVERY_MS) return 'skipped';
  busy = true;
  try {
    const res = await fetch('/api/crm/session-checkin', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', credentials: 'same-origin' });
    if (res.ok) { lastSession = sid; lastAt = now; return 'ok'; }
    if (res.status === 403) { const j = await res.json().catch(() => null) as { paused?: unknown } | null; return j?.paused === true ? 'paused' : 'skipped'; }
    return res.status === 401 ? 'ended' : 'skipped';
  } catch { return 'skipped'; }
  finally { busy = false; }
}

/**
 * After 'ended': ask the sign-in system itself, with the browser's own current sign-in (which it refreshes first if it has run out).
 * True only for a plain refusal. A network problem, a server error, a busy sign-in system, or a sign-in that turns out to be fine
 * all answer false.
 */
export async function confirmEnded(getUser: () => Promise<{ data: { user: unknown }; error: unknown }>): Promise<boolean> {
  try {
    const { data, error } = await getUser();
    if (data?.user) return false;
    return !!error && isPlainRefusal((error as { status?: number } | null)?.status);
  } catch { return false; }
}

/** A one-time line for the sign-in screen after the CRM has signed this browser out ("This login is paused…"). */
export const PAUSED_NOTE = 'This login is paused. Ask the account owner to turn it back on.';
const NOTE_KEY = 'crm-signin-note';
export function leaveSignInNote(text: string) { try { sessionStorage.setItem(NOTE_KEY, text); } catch { /* private mode: the screen just shows no line */ } }
export function takeSignInNote(): string {
  try { const t = sessionStorage.getItem(NOTE_KEY) ?? ''; if (t) sessionStorage.removeItem(NOTE_KEY); return t; } catch { return ''; }
}
