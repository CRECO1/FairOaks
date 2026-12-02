// Date helpers for the Copilot. The model used to work out "Wednesday" -> YYYY-MM-DD on its own and sometimes landed a day
// (or a whole month) off, and the confirm card only showed the bare date, so nobody could see the mistake. Everything here is
// computed in code, in Central time, so the prompt can hand the model a lookup table and the tools can refuse a date that
// does not match the weekday the agent actually said.
const TZ = 'America/Chicago';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Today's calendar date in Central, as YYYY-MM-DD. */
export function centralToday(now: Date = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return p; // en-CA formats as YYYY-MM-DD
}

function parts(iso: string): { y: number; m: number; d: number; dow: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? '').trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null; // 2026-02-31 etc.
  return { y, m: mo, d, dow: t.getUTCDay() };
}

export function addDays(iso: string, n: number): string {
  const p = parts(iso)!;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/** "Thu, Dec 3, 2026" — for confirm cards and activity lines. Returns the input unchanged if it is not a real date. */
export function dayLabel(iso: string): string {
  const p = parts(iso);
  if (!p) return String(iso ?? '');
  return `${DAYS[p.dow].slice(0, 3)}, ${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

/** The next 15 days as "Wed 2026-12-02 (today)" lines, so the model looks a weekday up instead of counting. */
export function calendarTable(now: Date = new Date()): string {
  const today = centralToday(now);
  const rows: string[] = [];
  for (let i = 0; i <= 14; i++) {
    const iso = addDays(today, i);
    const p = parts(iso)!;
    rows.push(`${DAYS[p.dow]} ${MONTHS[p.m - 1]} ${p.d} = ${iso}${i === 0 ? ' (TODAY)' : i === 1 ? ' (tomorrow)' : ''}`);
  }
  return rows.join('\n');
}

const WEEKDAY_WORDS: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
/** "Wednesday" / "wed" -> 3; anything else -> null. */
export function weekdayIndex(word: unknown): number | null {
  const w = String(word ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return null;
  const k = Object.keys(WEEKDAY_WORDS).find(k => w === k || (w.startsWith(k) && DAYS.some(d => d.toLowerCase() === w)));
  return k === undefined ? null : WEEKDAY_WORDS[k];
}

/**
 * Check a date the model chose. Returns an error message for the MODEL (tell it to ask the agent) or null when fine.
 * `weekday` is the day name the agent actually said, if any; a mismatch means the model did the date maths wrong.
 */
export function dateProblem(date: unknown, weekday?: unknown, opts: { allowPast?: boolean; now?: Date } = {}): string | null {
  const now = opts.now ?? new Date();
  const iso = String(date ?? '').trim();
  const p = parts(iso);
  if (!p) return `“${iso}” is not a real calendar date (need YYYY-MM-DD). Look the day up in the calendar table in your instructions, or ask the agent which date they mean.`;
  const today = centralToday(now);
  if (iso < today && !opts.allowPast) return `${dayLabel(iso)} is already in the past (today is ${dayLabel(today)}). Do not guess: tell the agent the date you ended up with and ask which day they meant.`;
  if (weekday !== undefined && weekday !== null && String(weekday).trim() !== '') {
    const want = weekdayIndex(weekday);
    if (want === null) return `I could not read “${weekday}” as a day of the week. Ask the agent which day they mean.`;
    if (want !== p.dow) return `${iso} is a ${DAYS[p.dow]}, but the agent said ${DAYS[want]}. Use the calendar table in your instructions to find the right ${DAYS[want]}; if it is not clear which ${DAYS[want]} they mean (for example today IS a ${DAYS[want]}, or it could be this week or next), ask them.`;
  }
  return null;
}
