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
