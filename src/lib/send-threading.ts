// Pure helpers for /api/gmail/send (kept apart so they can be tested without sending anything).
//
// 1) Follow-ups stay in each person's own Gmail thread. The CRM sends "See who opens it" as one separate copy per person, so each
//    person has their OWN Gmail thread. A follow-up (same subject, "Re:" ignored) must reuse THAT person's earlier copy as its
//    thread + In-Reply-To, whatever the composer knew: a saved draft, a contact card, a reply opened from the Sent list.
// 2) The duplicate-send guard: the same email (same subject and text) to the same people within minutes is sent once.
// 3) The repeat warning: someone who already got nearly this email from this mailbox in the last day. Unlike (2) it also sees a
//    second copy sent from an OLDER version of the same draft (2026-11-24: 93% the same wording, 86 seconds apart), and it is a
//    warning with a way through ("Send again"), never a dead end.
import { htmlToText } from './html-text';
import { stripSentNote } from './send-copies';

export type PriorRow = { to_email?: string | null; subject?: string | null; gmail_thread_id?: string | null; rfc_message_id?: string | null; email_at?: string | null };
export type Prior = { threadId: string; rfcId: string };

export const normSubject = (s: string) => (s ?? '').replace(/^\s*((re|fwd?):\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
export const plainAddr = (a: string) => ((a ?? '').match(/<([^>]+)>/)?.[1] ?? a ?? '').trim().toLowerCase();

const THREAD_ID_RE = /^[\w-]{1,64}$/;
const MESSAGE_ID_RE = /^<[^<>\s]+>$/;

/** The most recent earlier email to this address with the same subject: its Gmail thread and Message-ID, or null. */
export function pickPriorCopy(rows: PriorRow[], subject: string, addr: string): Prior | null {
  const want = normSubject(subject), a = addr.trim().toLowerCase();
  if (!want || !a) return null;
  const hits = rows
    .filter(r => !!r.gmail_thread_id && !!r.rfc_message_id && normSubject(r.subject ?? '') === want && (r.to_email ?? '').toLowerCase().includes(a))
    .filter(r => THREAD_ID_RE.test(r.gmail_thread_id!) && MESSAGE_ID_RE.test(r.rfc_message_id!.trim()))
    .sort((x, y) => String(y.email_at ?? '').localeCompare(String(x.email_at ?? '')));
  const top = hits[0];
  return top ? { threadId: top.gmail_thread_id!, rfcId: top.rfc_message_id!.trim() } : null;
}

const flat = (s: string) => (s ?? '').replace(/\s+/g, ' ').trim();

/** True when EVERY recipient already got this exact email (same subject and text) in the rows given (the last few minutes). */
export function isDuplicateSend(rows: Array<{ to_email?: string | null; subject?: string | null; body?: string | null }>, addrs: string[], subjects: string[], bodyPlain: string): boolean {
  if (!addrs.length) return false;
  const body = flat(bodyPlain), subs = new Set(subjects.map(s => s.trim().toLowerCase()));
  return addrs.every(a => rows.some(r => subs.has((r.subject ?? '').trim().toLowerCase()) && flat(r.body ?? '') === body && (r.to_email ?? '').toLowerCase().includes(a.toLowerCase())));
}

// ── 3) The repeat warning ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type SentRow = {
  id?: string | null; to_email?: string | null; cc_emails?: string | null; bcc_emails?: string | null; subject?: string | null;
  body?: string | null; body_html?: string | null; email_at?: string | null; created_at?: string | null;
};
/** Who already has it. `token` names the newest earlier email: "Send again" must quote it, so one yes cannot wave through a later, different repeat. */
export type RepeatInfo = { who: Array<{ email: string; at: string }>; at: string; exact: boolean; token: string };
export type Typed = { typed: string; quoted: string };

export const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const EXACT_WINDOW_MS = 10 * 60 * 1000;
/** Share of the words two emails must have in common to count as "mostly the same wording". */
export const REPEAT_LIKENESS = 0.8;
/** Below this many typed words an email is "short": only the very same words (and the same quoted message) make it a repeat. */
export const SHORT_WORDS = 12;
const MAX_TYPED = 20_000, QUOTE_HEAD = 300;

const SIGNATURE_RE = /<div\b[^>]*(?:class|data-smartmail)\s*=\s*["'][^"']*gmail_signature/i;
const QUOTE_RE = /<(?:div|blockquote)\b[^>]*class\s*=\s*["'][^"']*gmail_quote|<blockquote\b[^>]*type\s*=\s*["']?cite/i;
const WROTE_LINE_RE = /(?:^|\n)[ \t>]*On [^\n]{5,200}wrote:[ \t]*(?=\n|$)/;
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Plain text (a row stored without its HTML): everything from the "On … wrote:" line down is the quoted message. */
export function typedPlain(text: string): Typed {
  const t = stripSentNote(String(text ?? '').replace(/\r\n?/g, '\n'));
  const m = t.search(WROTE_LINE_RE);
  return { typed: tidy(m >= 0 ? t.slice(0, m) : t).slice(0, MAX_TYPED), quoted: m >= 0 ? tidy(t.slice(m)).slice(0, QUOTE_HEAD) : '' };
}

/**
 * What the sender actually typed, apart from what every email of theirs carries: the signature block is cut (two short, different
 * emails share a long signature) and so is the quoted message under a reply (two different replies share a long quote). `quoted` is
 * the start of that quoted message, which tells one reply in a thread from the next.
 */
export function typedText(html: string): Typed {
  let h = String(html ?? ''), quotedHtml = '';
  const q = h.search(QUOTE_RE);
  if (q >= 0) { quotedHtml = h.slice(q); h = h.slice(0, q); }
  const s = h.search(SIGNATURE_RE);
  if (s >= 0) h = h.slice(0, s);
  const own = typedPlain(htmlToText(h));
  if (!quotedHtml) return own;
  const qs = quotedHtml.search(SIGNATURE_RE); // our own signature, added after the quote
  return { typed: own.typed, quoted: tidy(htmlToText(qs >= 0 ? quotedHtml.slice(0, qs) : quotedHtml)).slice(0, QUOTE_HEAD) };
}

const wordsOf = (s: string) => s.split(/\s+/).map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);

/** 0…1: the share of words two texts have in common (each word counted as often as it appears, order ignored). */
export function likeness(a: string, b: string): number {
  const wa = wordsOf(a), wb = wordsOf(b);
  if (!wa.length || !wb.length) return wa.length === wb.length ? 1 : 0;
  const left = new Map<string, number>();
  for (const w of wa) left.set(w, (left.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of wb) { const n = left.get(w) ?? 0; if (n > 0) { shared++; left.set(w, n - 1); } }
  return (2 * shared) / (wa.length + wb.length);
}

/** The same message? Long ones: mostly the same words. Short ones ("Sounds good."): the very same words AND the same quoted message. */
export function sameWording(a: Typed, b: Typed): boolean {
  const na = wordsOf(a.typed).length, nb = wordsOf(b.typed).length;
  if (Math.min(na, nb) < SHORT_WORDS) return (na + nb > 0 || !!a.quoted) && a.typed === b.typed && a.quoted === b.quoted;
  return likeness(a.typed, b.typed) >= REPEAT_LIKENESS;
}

/** Every address in these header strings, bare and lowercased ("Bob <bob@x.com>, amy@y.com" → bob@x.com, amy@y.com). */
export const addrTokens = (...lists: Array<string | null | undefined>): string[] =>
  [...new Set(lists.flatMap(s => String(s ?? '').split(/[,;]/)).map(plainAddr).filter(a => /^[^@\s]+@[^@\s]+$/.test(a)))];

/**
 * Did any of these people already get this email? `rows` = what this mailbox sent lately. A row counts when it went to that person
 * (To, Cc or Bcc, whole address), has the same subject ("Re:" / "Fwd:" ignored), is under 24 hours old and reads the same
 * (sameWording); or is under 10 minutes old with the identical text, the old exact guard. `exact` = every recipient got the identical one.
 */
export function repeatCheck(rows: SentRow[], msg: { recipients: string[]; subject: string; bodyHtml: string }, nowMs: number): RepeatInfo | null {
  const want = normSubject(msg.subject);
  const people = addrTokens(msg.recipients.join(','));
  if (!want || !people.length) return null;
  const mine = typedText(msg.bodyHtml);
  const minePlain = flat(htmlToText(msg.bodyHtml).slice(0, 4000));
  const latest = new Map<string, { at: number; id: string; exact: boolean }>();
  for (const r of rows) {
    const at = Date.parse(String(r.email_at ?? r.created_at ?? ''));
    if (!Number.isFinite(at) || at > nowMs + 60_000 || nowMs - at > REPEAT_WINDOW_MS) continue;
    if (normSubject(r.subject ?? '') !== want) continue;
    const got = new Set(addrTokens(r.to_email, r.cc_emails, r.bcc_emails));
    const shared = people.filter(p => got.has(p));
    if (!shared.length) continue;
    const exact = nowMs - at <= EXACT_WINDOW_MS && flat(r.body ?? '') === minePlain;
    if (!exact && !sameWording(mine, r.body_html ? typedText(r.body_html) : typedPlain(r.body ?? ''))) continue;
    for (const p of shared) { const cur = latest.get(p); if (!cur || at > cur.at) latest.set(p, { at, id: String(r.id ?? ''), exact }); }
  }
  if (!latest.size) return null;
  const who = people.filter(p => latest.has(p)).map(p => ({ email: p, at: new Date(latest.get(p)!.at).toISOString() }));
  const newest = [...latest.values()].sort((x, y) => y.at - x.at)[0];
  return { who, at: new Date(newest.at).toISOString(), exact: people.every(p => latest.get(p)?.exact === true), token: newest.id || String(newest.at) };
}

const CENTRAL = 'America/Chicago';
const joinNames = (n: string[]) => (n.length <= 1 ? n.join('') : n.length === 2 ? `${n[0]} and ${n[1]}` : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`);

/** "6:11 PM (2 minutes ago)" · "4:02 PM yesterday" style: when the earlier email went, Central time, for the warning box. */
export function repeatWhen(atIso: string, nowMs: number): string {
  const at = new Date(atIso), mins = Math.max(0, Math.round((nowMs - at.getTime()) / 60_000));
  const time = at.toLocaleTimeString('en-US', { timeZone: CENTRAL, hour: 'numeric', minute: '2-digit' });
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: CENTRAL });
  const ago = mins < 1 ? 'just now' : mins < 60 ? `${mins} minute${mins === 1 ? '' : 's'} ago` : `${Math.round(mins / 60)} hour${Math.round(mins / 60) === 1 ? '' : 's'} ago`;
  return day(at) === day(new Date(nowMs)) ? `${time} (${ago})` : `${time} yesterday (${ago})`;
}

/** One plain sentence for the warning, the error text and the Send later list. `names` maps an address to a display name when the screen knows one. */
export function repeatSentence(info: RepeatInfo, nowMs: number, names: (email: string) => string = e => e): string {
  const shown = info.who.slice(0, 4).map(w => names(w.email));
  const extra = info.who.length - shown.length;
  const people = joinNames(extra > 0 ? [...shown, `${extra} more`] : shown);
  return `${people} already got ${info.exact ? 'this exact email' : 'this email'} from you at ${repeatWhen(info.at, nowMs)}.`;
}
