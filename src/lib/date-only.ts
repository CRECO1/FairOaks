// Date-only values ("YYYY-MM-DD": lease dates, birthdays) are calendar days, not instants. `new Date('2027-04-30')` reads
// one as UTC midnight, which is April 29 in Central time, so read them through here.

/** The value as local midnight of that calendar day. */
export function parseDateOnly(value: string): Date {
  return new Date(`${value.slice(0, 10)}T00:00:00`);
}

/** Whole calendar days from today to the date: 0 = today, negative = past. Rounded, so a DST change cannot shift it. */
export function daysUntilDate(value: string, now: Date = new Date()): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((parseDateOnly(value).getTime() - today.getTime()) / 86_400_000);
}

/** Whole calendar days to the next time this birthday comes round: 0 = today. */
export function daysUntilBirthday(birthday: string, now: Date = new Date()): number {
  const born = parseDateOnly(birthday);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let next = new Date(today.getFullYear(), born.getMonth(), born.getDate());
  if (next < today) next = new Date(today.getFullYear() + 1, born.getMonth(), born.getDate());
  return Math.round((next.getTime() - today.getTime()) / 86_400_000);
}

/** The date moved back by a number of calendar days (the "contact by" day ahead of a lease expiration). */
export function daysBeforeDate(value: string, days: number): Date {
  const d = parseDateOnly(value);
  d.setDate(d.getDate() - days);
  return d;
}
