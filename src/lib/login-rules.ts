// Rules about CRM logins that need no database and no browser, so they can be tested on their own (scripts/login-rules.test.ts):
// what a browser string is called on screen, when a login counts as unused, who may pause whom, and what a new password must be.
// Nothing here imports anything: the server routes, the Settings screen and the tests all use the same answers.

// ── Passwords ────────────────────────────────────────────────────────────────
export const PASSWORD_MIN = 12;
/** The sign-in system hashes with bcrypt, which ignores everything past 72 bytes; a longer password would be silently cut. */
export const PASSWORD_MAX_BYTES = 72;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Why this new password can't be used, in words for the person typing it, or null when it is fine. */
export function passwordProblem(next: string, confirm: string, current?: string): string | null {
  if (next.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (byteLength(next) > PASSWORD_MAX_BYTES) return 'That is too long. Use 72 characters or fewer.';
  if (!next.trim()) return 'A password can’t be only spaces.';
  if (new Set(next).size < 4) return 'Use more than a few different characters.';
  if (next !== confirm) return 'The two new passwords don’t match.';
  if (current !== undefined && next === current) return 'The new password is the same as the current one.';
  return null;
}

// ── What a device is called ──────────────────────────────────────────────────
const BROWSER_MARK = /^Mozilla\/\d/;

/** True for something that looks like a person's web browser; false for a script, a server or an empty string. */
export function isBrowser(ua: string | null | undefined): boolean {
  const s = (ua ?? '').trim();
  return BROWSER_MARK.test(s) && /(Chrome|CriOS|Safari|Firefox|FxiOS|Edg|OPR|SamsungBrowser)\//.test(s) && !/bot|crawler|spider|headless/i.test(s);
}

function osOf(s: string): string {
  if (/iPhone|iPod/.test(s)) return 'iPhone';
  if (/iPad/.test(s)) return 'iPad';
  if (/Android/.test(s)) return 'Android';
  if (/CrOS/.test(s)) return 'Chromebook';
  if (/Windows/.test(s)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(s)) return 'Mac';
  if (/Linux|X11/.test(s)) return 'Linux';
  return '';
}

function browserOf(s: string): string {
  // Order matters: Edge and Opera also say "Chrome", and every one of them says "Safari".
  if (/Edg(e|A|iOS)?\//.test(s)) return 'Edge';
  if (/OPR\/|Opera/.test(s)) return 'Opera';
  if (/SamsungBrowser\//.test(s)) return 'Samsung Internet';
  if (/Firefox\/|FxiOS\//.test(s)) return 'Firefox';
  if (/Chrome\/|CriOS\//.test(s)) return 'Chrome';
  if (/Safari\//.test(s)) return 'Safari';
  return '';
}

/** "Chrome on Mac", "Safari on iPhone", or for anything that is not a browser "A program (curl)". Never the raw string. */
export function deviceLabel(ua: string | null | undefined): string {
  const s = (ua ?? '').trim();
  if (!s) return 'Unknown device';
  if (!isBrowser(s)) {
    const name = (s.match(/^[A-Za-z][A-Za-z0-9._-]{0,23}/)?.[0] ?? '').replace(/^Mozilla$/, '');
    return name ? `A program (${name})` : 'A program';
  }
  const b = browserOf(s), o = osOf(s);
  return b && o ? `${b} on ${o}` : b || o || 'A web browser';
}

// ── Unused logins ────────────────────────────────────────────────────────────
export const UNUSED_DAYS = 60;
const DAY = 86_400_000;

/** Whole days since this login was last active, or null when it has never been used. An unreadable date counts as never. */
export function daysSince(iso: string | null | undefined, nowMs: number): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / DAY));
}

/**
 * What the team screen says about how recently a login was used:
 *   never  - created but nobody has signed in (flagged once it is a week old, so a fresh invite is not flagged)
 *   unused - last active 60 or more days ago
 *   ok     - anything else
 */
export function usageFlag(lastActiveIso: string | null | undefined, createdIso: string | null | undefined, nowMs: number): 'ok' | 'never' | 'unused' {
  const days = daysSince(lastActiveIso, nowMs);
  if (days === null) { const age = daysSince(createdIso, nowMs); return age !== null && age >= 7 ? 'never' : 'ok'; }
  return days >= UNUSED_DAYS ? 'unused' : 'ok';
}

// ── The sign-in record ───────────────────────────────────────────────────────
// One row per sign-in (supabase/login-security-2026-12.sql). Two things write it: the CRM itself says "this sign-in is open in
// me, on this device" (the check-in), and a job every 10 minutes compares the sign-in system's own list with the record.

/** How often an open CRM says it is still there, and so how soon a paused or signed-out login notices. */
export const CHECKIN_EVERY_MS = 5 * 60_000;
/** A sign-in that has not opened the CRM this long after it began was made somewhere other than the CRM's own sign-in screen. */
export const CHECKIN_GRACE_MIN = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

/**
 * The sign-in a token belongs to, read from the token's own payload. This does NOT check the token: callers use it only after the
 * sign-in system has accepted the token (server), or to tell two of their own sign-ins apart (browser). Null when it has none.
 */
export function sessionIdFromToken(token: string | null | undefined): string | null {
  const part = (token ?? '').split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const json = decodeURIComponent(Array.from(bin, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''));
    const id = (JSON.parse(json) as { session_id?: unknown }).session_id;
    return isUuid(id) ? id.toLowerCase() : null;
  } catch { return null; }
}

/**
 * Did the sign-in system plainly refuse? Only a plain refusal may sign a browser out. "Too many requests" (429) and a timeout (408)
 * are the system being busy; 5xx, or no answer at all (0), are it being down. None of those says anything about the sign-in.
 */
export function isPlainRefusal(status: unknown): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * A signed-in browser asked for its own profile and got nothing back. That is a first login ONLY if the sign-in is still good:
 * the database also answers "nothing" to a pass whose sign-in was ended or whose login is paused (login-cutoff-2026-12.sql).
 * Given what the sign-in system itself says about the browser's sign-in:
 *   first_login - the sign-in is fine: this login really has no profile yet
 *   ended       - the sign-in system plainly refused it
 *   paused      - the login is paused
 *   unsure      - no clear answer (offline, busy, down): create nothing, sign nobody out, let the person try again
 */
export type NoProfileVerdict = 'first_login' | 'ended' | 'paused' | 'unsure';
export function noProfileVerdict(
  who: { user: { banned_until?: string | null } | null | undefined; error: { status?: number } | null | undefined },
  nowMs: number,
): NoProfileVerdict {
  if (who.error) return isPlainRefusal(who.error.status) ? 'ended' : 'unsure';
  if (!who.user) return 'unsure';
  const until = Date.parse(String(who.user.banned_until ?? ''));
  if (Number.isFinite(until) && until > nowMs) return 'paused';
  return 'first_login';
}

/** The private cookie that tells one browser from another: 32 random bytes, base64url. Anything else is thrown away and replaced. */
export const DEVICE_COOKIE = 'crm_device';
export const isDeviceCookie = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);

/**
 * Is a sign-in on this device news?
 *   baseline          - the sign-in was already open when recording began: its device is learned without a word
 *   deviceSeenBefore  - this login has opened the CRM in this browser before
 */
export function deviceNews(a: { baseline: boolean; deviceSeenBefore: boolean }): 'known' | 'new' {
  return a.baseline || a.deviceSeenBefore ? 'known' : 'new';
}

export type SignInNotice = 'new_device' | 'outside_crm';
export type SignInRow = { baseline: boolean; signedInAt: string; checkedInAt: string | null; newDevice: boolean | null };

/**
 * What the person and the owner should be told about one sign-in, or null for nothing.
 *   new_device  - the CRM was opened on a device this login has not used before
 *   outside_crm - the login was used, and 20 minutes later the CRM itself still had not opened on it: a script or another program
 * A sign-in the CRM opened on, on a known device, is never news. An unreadable date is treated as "not yet", never as an alarm.
 */
export function signInNotice(row: SignInRow, nowMs: number): SignInNotice | null {
  if (row.baseline) return null;
  if (row.checkedInAt) return row.newDevice === true ? 'new_device' : null;
  const began = Date.parse(row.signedInAt);
  if (!Number.isFinite(began)) return null;
  return nowMs - began >= CHECKIN_GRACE_MIN * 60_000 ? 'outside_crm' : null;
}

/** The latest of several times (ISO), ignoring blanks and unreadable ones; null when there is none. */
export function latestTime(times: (string | null | undefined)[]): string | null {
  let best: number | null = null;
  for (const t of times) { const v = t ? Date.parse(t) : NaN; if (Number.isFinite(v) && (best === null || v > best)) best = v; }
  return best === null ? null : new Date(best).toISOString();
}

/** The words for one notice: subject and paragraphs, for the person themself or for the owner about someone else. No address, no location. */
export function noticeWords(kind: SignInNotice, a: { email: string; device: string; when: string; forOwner: boolean }): { subject: string; paragraphs: string[] } {
  const whose = a.forOwner ? `The CRM login ${a.email}` : 'Your CRM login';
  if (kind === 'new_device') {
    return {
      subject: a.forOwner ? `CRM: ${a.email} signed in on a new device` : 'Your CRM login was used on a new device',
      paragraphs: [
        `${whose} was used on a device it has not used before: ${a.device}, ${a.when}.`,
        a.forOwner
          ? 'If that is expected, there is nothing to do. If not, open Broker / Agents in the CRM and press Pause login or Sign out everywhere on that person.'
          : 'If this was you, there is nothing to do. If it was not, change your password now (Settings > Security > Change password) and tell the account owner.',
      ],
    };
  }
  return {
    subject: a.forOwner ? `CRM: ${a.email} was used outside the CRM sign-in screen` : 'Your CRM login was used outside the CRM',
    paragraphs: [
      `${whose} was signed in to on ${a.when}, and the CRM itself was not opened with that sign-in. That is what a script or another program using the password looks like (it reported itself as: ${a.device}).`,
      a.forOwner
        ? 'If you did not expect this, open Broker / Agents in the CRM and press Sign out everywhere on that person, then have them change their password.'
        : 'If this was not you, change your password now (Settings > Security > Change password) and tell the account owner.',
    ],
  };
}

// ── Who may do what to a login ───────────────────────────────────────────────
export type LoginAction = 'pause' | 'unpause' | 'sign_out';
type Who = { id: string; role: string | null | undefined };

/** Why `actor` may not do this to `target`, in words for the screen, or null when it is allowed. Owner only, never on an owner login. */
export function loginActionProblem(actor: Who, target: Who, action: LoginAction): string | null {
  if (actor.role !== 'super_admin') return 'Only the account owner can do this.';
  if (!target.id) return 'That login was not found.';
  if (target.id === actor.id) {
    if (action === 'pause' || action === 'unpause') return 'You can’t pause your own login.';
    return 'For your own login, use Sign out everywhere in Settings.';
  }
  if (target.role === 'super_admin') return 'An owner login can’t be changed from here.';
  return null;
}
