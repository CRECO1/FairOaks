// How can this contact be reached? One rule for every screen that counts or filters by it (the Contacts chips and the
// dashboard's Contacts tile), with no database in it.
//
// "Mail only" was added 2026-12: on that day 1,804 commercial contacts had no email and no phone, but 1,376 of them had
// a mailing address (1,252 are owner companies read from county records). They can be reached by post, so they are their
// own group and no longer hide the 428 cards that truly have nothing.

export type Reach = 'both' | 'email' | 'phone' | 'mail' | 'none';

export interface ReachContact {
  email?: string | null;
  extra_emails?: string[] | null;
  phone?: string | null;
  cell_phone?: string | null;
  address?: string | null;
  city?: string | null;
  zip?: string | null;
}

const has = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export const hasEmail = (c: ReachContact) =>
  (has(c.email) && c.email.includes('@')) || (Array.isArray(c.extra_emails) && c.extra_emails.some(e => has(e) && e.includes('@')));

/** A number someone could dial: seven digits or more ("ext 4" or a stray dash is not a phone). */
export const hasPhone = (c: ReachContact) => [c.phone, c.cell_phone].some(p => has(p) && p.replace(/\D/g, '').length >= 7);

/** A street line plus a city or a zip: enough to post a letter. */
export const hasMailingAddress = (c: ReachContact) => has(c.address) && (has(c.city) || has(c.zip));

export function reachOf(c: ReachContact): Reach {
  const e = hasEmail(c), p = hasPhone(c);
  if (e && p) return 'both';
  if (e) return 'email';
  if (p) return 'phone';
  return hasMailingAddress(c) ? 'mail' : 'none';
}

export interface ReachCounts { both: number; email: number; phone: number; mail: number; none: number }

export function reachCounts(contacts: ReachContact[]): ReachCounts {
  const n: ReachCounts = { both: 0, email: 0, phone: 0, mail: 0, none: 0 };
  for (const c of contacts) n[reachOf(c)]++;
  return n;
}
