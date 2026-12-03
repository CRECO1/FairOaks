// "See who opens it" logs ONE crm_deal_emails row PER PERSON for a single email. This folds those copies back into one send for
// the tracking view and the deal / contact cards. A copy = a tracked sent row addressed to exactly one person, with the same
// subject and sender, logged within a minute of the previous copy, to someone not already in that send.
import { normSubject, SAME_SEND_MS } from './sent-groups';

export type CopyRow = {
  from_email: string; to_email: string; subject: string; created_at?: string | null; email_at?: string | null;
  direction?: string; tracked?: boolean; opened_at?: string | null; open_count?: number | null; last_opened_at?: string | null;
};

const addresses = (raw: string) => (raw.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) ?? []).map(a => a.toLowerCase());
const addressedTo = (raw: string) => { const all = [...new Set(addresses(raw))]; return all.length === 1 ? all[0] : ''; };
const sentMs = (r: CopyRow) => new Date(r.email_at ?? r.created_at ?? '').getTime();

/** Every row exactly once, as lists: copies of one send together, everything else alone. Order follows each list's first row in the input. */
export function foldCopies<T extends CopyRow>(rows: T[]): T[][] {
  type Open = { rows: T[]; people: Set<string>; lastAt: number };
  const open = new Map<string, Open>();
  const sendOf = new Map<T, T[]>();
  for (const r of [...rows].sort((a, b) => (sentMs(a) || 0) - (sentMs(b) || 0))) {
    const to = addressedTo(r.to_email ?? ''), at = sentMs(r), subject = normSubject(r.subject ?? '');
    // The tracking view only loads sent + tracked rows and does not select those two columns, hence "not false / not received".
    if (r.direction === 'received' || r.tracked === false || !to || !subject || !Number.isFinite(at)) { sendOf.set(r, [r]); continue; }
    const key = `${addresses(r.from_email ?? '')[0] ?? ''}|${subject}`;
    const cur = open.get(key);
    if (cur && at - cur.lastAt <= SAME_SEND_MS && !cur.people.has(to)) { cur.rows.push(r); cur.people.add(to); cur.lastAt = at; sendOf.set(r, cur.rows); }
    else { const next = { rows: [r], people: new Set([to]), lastAt: at }; open.set(key, next); sendOf.set(r, next.rows); }
  }
  const out: T[][] = [], seen = new Set<T[]>();
  for (const r of rows) { const s = sendOf.get(r)!; if (!seen.has(s)) { seen.add(s); out.push(s); } }
  return out;
}

export const openCount = (r: CopyRow) => Math.max(r.open_count ?? 0, r.opened_at ? 1 : 0);

/** Drops the "Sent to a, b — reply to include everyone." line gmail-send puts on top of each separate copy, so previews start with the message. */
export const stripSentNote = (body: string) => body.replace(/^\s*Sent to .{0,400}? — reply to include everyone\.\s*/i, '');

/** Opened first (most opens first), then not opened: the people worth a call lead the line. */
export const byOpens = <T extends CopyRow>(copies: T[]) => [...copies].sort((a, b) => openCount(b) - openCount(a));
