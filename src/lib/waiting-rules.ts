/**
 * The rules for "what is waiting on a person", in one client-safe place (no server imports) so the dashboard, the
 * /api/crm/waiting endpoint and the 8 am phone alert all count the same things and print the same words.
 */

export interface WaitingCounts { callbacks: number; texts: number; overdue: number; dueToday: number; quietDeals: number }
export const NO_WAITING: WaitingCounts = { callbacks: 0, texts: 0, overdue: 0, dueToday: 0, quietDeals: 0 };

/** Everything in the line added up — zero means "all caught up". */
export const waitingTotal = (c: Partial<WaitingCounts>): number =>
  (c.callbacks ?? 0) + (c.texts ?? 0) + (c.overdue ?? 0) + (c.dueToday ?? 0) + (c.quietDeals ?? 0);

/** "6 call-backs · 2 texts · 3 overdue · 1 due today · 2 quiet deals" — people first, zero parts left out, '' when nothing waits. */
export function waitingLine(c: Partial<WaitingCounts>): string {
  const n = (v: number | undefined, one: string, many: string) => (v ? `${v} ${v === 1 ? one : many}` : '');
  return [
    n(c.callbacks, 'call-back', 'call-backs'),
    n(c.texts, 'text', 'texts'),
    n(c.overdue, 'overdue', 'overdue'),
    n(c.dueToday, 'due today', 'due today'),
    n(c.quietDeals, 'quiet deal', 'quiet deals'),
  ].filter(Boolean).join(' · ');
}

/** An open deal counts as "gone quiet" once nobody has touched it for this many days. */
export const QUIET_DAYS = 14;
/** Whole days since a deal's last touch (a plain date is read as noon, so a time zone never moves it a day). */
export const daysQuiet = (lastTouch: string, now: number = Date.now()): number =>
  Math.floor((now - new Date(lastTouch + (lastTouch.length === 10 ? 'T12:00:00' : '')).getTime()) / 86_400_000);
export const isQuietDeal = (d: { stage?: string | null; last_touch?: string | null }, now: number = Date.now()): boolean =>
  !['Closed', 'Lost'].includes(d.stage ?? '') && !!d.last_touch && daysQuiet(d.last_touch, now) >= QUIET_DAYS;
