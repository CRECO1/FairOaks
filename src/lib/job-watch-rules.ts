// The rules of the hourly job watch, with no database in them so each one can be tested:
// what counts as a problem, what the owner is told in plain words, and when (new problem, one reminder a day,
// one "back to normal" note, phone alerts held overnight). The part that reads and sends is src/lib/job-watch.ts.
import type { JobHealth } from '@/lib/job-health';

export type ProblemKind = 'failed' | 'late' | 'quiet' | 'stuck' | 'gmail' | 'backup';
export type Problem = {
  /** Stable name for remembering that the owner was told: a job key, 'send-later', 'gmail:<connection id>', 'backup'. */
  key: string;
  label: string;
  kind: ProblemKind;
  sentence: string;
  /** ISO time the trouble started, when known. */
  since?: string | null;
  /** false = shown on the dashboard card only, because another alarm already phones the owner (the backup check). */
  alert: boolean;
};

const H = 3_600_000;
export const REMIND_AFTER_MS = 24 * H;
/** This many jobs stopped at once is one problem (the scheduler), not that many alerts. */
export const COLLAPSE_AT = 5;

/** "Tue 3:10 PM" in Central time; adds the date once it is more than six days back. */
export function fmtWhen(iso: string | number | null | undefined, now: number): string {
  if (iso == null) return 'an unknown time';
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return 'an unknown time';
  const old = now - t > 6 * 24 * H;
  return new Date(t).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', ...(old ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' }).replace(',', '');
}
const ago = (t: number, now: number) => { const h = (now - t) / H; return h < 48 ? `${Math.max(1, Math.round(h))} hours` : `${Math.round(h / 24)} days`; };
const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().replace(/[.]$/, '');

/** One scheduled job's status as a sentence for the owner, or null when the job is fine. */
export function problemFor(j: JobHealth, now: number): Problem | null {
  const last = j.runs[0];
  if (j.status === 'late') {
    const sentence = last
      ? `${j.label} has not run since ${fmtWhen(last.ran_at, now)} (it normally runs ${j.when}).`
      : `${j.label} has never run since it started being watched (it should run ${j.when}).`;
    return { key: j.key, label: j.label, kind: 'late', sentence, since: last?.ran_at ?? null, alert: true };
  }
  if (j.status === 'failed') {
    const why = clean(last?.summary) || 'the last run failed';
    const since = j.lastOkAt ? ` It last worked ${fmtWhen(j.lastOkAt, now)}.` : '';
    return { key: j.key, label: j.label, kind: 'failed', sentence: `${j.label} is failing: ${why}.${since}`, since: j.lastOkAt ?? last?.ran_at ?? null, alert: true };
  }
  if (j.status === 'quiet') {
    const base = j.lastReal?.ran_at ?? j.firstRowAt;
    const t = base ? Date.parse(base) : now;
    const what = j.quietSay ?? `${j.label} has had nothing to do`;
    return { key: j.key, label: j.label, kind: 'quiet', sentence: `${what} in ${ago(t, now)} (since ${fmtWhen(t, now)}), although the job is running.${j.quietNote ? ` ${j.quietNote}` : ''}`, since: base ?? null, alert: true };
  }
  return null;
}

/** What to show or send: when many jobs have stopped at once, say so in one sentence instead of one line each. */
export function compose(problems: Problem[], now: number): Problem[] {
  const late = problems.filter(p => p.kind === 'late');
  if (late.length < COLLAPSE_AT) return problems;
  const times = late.map(p => (p.since ? Date.parse(p.since) : NaN)).filter(Number.isFinite);
  const first = times.length ? Math.min(...times) : null;
  const one: Problem = {
    key: 'scheduler', label: 'The scheduler', kind: 'late', alert: true, since: first ? new Date(first).toISOString() : null,
    sentence: `${late.length} scheduled jobs have stopped running${first ? ` (the first since ${fmtWhen(first, now)})` : ''}. The scheduler itself may be down, or its password setting (CRON_SECRET) may be missing.`,
  };
  return [one, ...problems.filter(p => p.kind !== 'late')];
}

export type WatchState = { status: string; alertedAt: number | null };
export type Decision = {
  /** Email these now: problems that are new, or still open a day after the last word about them. */
  email: Problem[];
  /** Phone these now. Held overnight; in the morning this includes what was emailed during the night and is still open. */
  push: Problem[];
  /** Problems the owner was told about that are over: one "back to normal" note. */
  cleared: { key: string; pushed: boolean }[];
  /** State to save, by key: 'error' = told by email and phone · 'warn' = emailed overnight, phone alert still owed · 'ok' = over. */
  next: Record<string, WatchState>;
  /** Remembered keys for jobs that no longer exist: forget them without a note. */
  drop: string[];
};

/**
 * Decide what to send. `prev` is what the owner has already been told (by problem key). `night` holds phone alerts
 * (9 PM to 7 AM Central); email is never held. `isKnown` says whether a remembered key still names something real.
 */
export function decideAlerts(prev: Record<string, WatchState>, problems: Problem[], now: number, opts: { night: boolean; isKnown: (key: string) => boolean }): Decision {
  const d: Decision = { email: [], push: [], cleared: [], next: {}, drop: [] };
  const open = new Map(problems.filter(p => p.alert).map(p => [p.key, p]));
  for (const p of open.values()) {
    const was = prev[p.key];
    const told = was && (was.status === 'error' || was.status === 'warn');
    if (!told) {                                    // new problem
      d.email.push(p);
      if (opts.night) d.next[p.key] = { status: 'warn', alertedAt: now };
      else { d.push.push(p); d.next[p.key] = { status: 'error', alertedAt: now }; }
    } else if (now - (was.alertedAt ?? 0) >= REMIND_AFTER_MS) {   // still open a day later: one reminder
      d.email.push(p);
      if (opts.night) d.next[p.key] = { status: 'warn', alertedAt: now };
      else { d.push.push(p); d.next[p.key] = { status: 'error', alertedAt: now }; }
    } else if (was.status === 'warn' && !opts.night) {            // emailed overnight, now it is morning
      d.push.push(p);
      d.next[p.key] = { status: 'error', alertedAt: was.alertedAt };
    }
  }
  for (const [key, was] of Object.entries(prev)) {
    if (open.has(key) || (was.status !== 'error' && was.status !== 'warn')) continue;
    if (!opts.isKnown(key)) { d.drop.push(key); continue; }
    d.cleared.push({ key, pushed: was.status === 'error' });
    d.next[key] = { status: 'ok', alertedAt: was.alertedAt };
  }
  return d;
}

/** 9 PM to 7 AM Central: phone alerts wait (the owner asked for this), email does not. */
export function isNight(now: number): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date(now))) % 24;
  return hour >= 21 || hour < 7;
}

/** The one phone alert for a run: the first problem, and how many more. Kept short for a lock screen. */
export function pushText(problems: Problem[], clearedLabels: string[]): { title: string; body: string } | null {
  if (problems.length) {
    const more = problems.length - 1;
    return {
      title: problems.length === 1 ? 'CRM: a scheduled job needs a look' : `CRM: ${problems.length} scheduled jobs need a look`,
      body: `${problems[0].sentence}${more > 0 ? ` (+${more} more, see the email or your dashboard)` : ''}`.slice(0, 240),
    };
  }
  if (clearedLabels.length) return { title: 'CRM: back to normal', body: `${clearedLabels.join(', ')} ${clearedLabels.length === 1 ? 'is' : 'are'} working again.`.slice(0, 240) };
  return null;
}
