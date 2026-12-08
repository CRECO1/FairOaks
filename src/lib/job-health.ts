import type { SupabaseClient } from '@supabase/supabase-js';

export type JobGroup = 'tagging' | 'system';
export type JobDef = {
  key: string; label: string; when: string;
  /** 'tagging' = the original lead-tagging jobs (admin panel on the Listings page); 'system' = every other scheduled job, watched hourly for the owner. */
  group?: JobGroup;
  /** Scheduled jobs: the longest gap that is still normal between two runs. Event-driven jobs (a call summary saved) have none. */
  maxHours?: number;
  /** A failed run only counts as a problem once there has been no good run for this long, so one blip is not an alarm. Without it, one failed run is a problem. */
  failHours?: number;
  /** "Ran but produced nothing": a problem once no run has done real work for this long. Only for jobs that normally always have something to do. */
  quietHours?: number;
  /** Plain words for that alert, e.g. "No MLS listing has changed". */
  quietSay?: string;
  quietNote?: string;
  /** What counts as a "real" run, one that actually did something (not just "nothing to do today"). System jobs record it themselves (detail.real). */
  real?: (detail: Record<string, unknown> | null) => boolean;
  realLabel: string;
};
const n = (d: Record<string, unknown> | null, k: string) => Number(d?.[k] ?? 0) > 0;
const sys = (key: string, label: string, when: string, maxHours: number, realLabel: string, more: Partial<JobDef> = {}): JobDef => ({ key, label, when, maxHours, realLabel, group: 'system', ...more });

export const JOBS: JobDef[] = [
  { key: 'attention-digest', label: 'Morning "Waiting on you" & 4 PM opens alert', when: 'weekdays at 8 AM and 4 PM Central', maxHours: 80, real: d => n(d, 'sent'), realLabel: 'an alert reached a phone' },
  { key: 'property-inquiry-digest', label: 'Morning inquiry alert', when: 'weekdays about 8–9 AM Central', maxHours: 80, real: d => n(d, 'sent'), realLabel: 'an alert reached a phone' },
  { key: 'targeted-replies', label: 'Outreach reply conversion', when: 'daily about 8:20–9:20 AM Central', maxHours: 36, real: d => n(d, 'converted'), realLabel: 'someone we reached out to was moved to asked' },
  { key: 'second-touch-drafts', label: 'Second-touch drafts', when: 'Mondays about 8:50–9:50 AM Central (drafts only, never sent)', maxHours: 204, real: d => n(d, 'made'), realLabel: 'a second-touch draft was saved' },
  { key: 'owner-update-drafts', label: 'Weekly owner update drafts', when: 'Mondays about 8:40–9:40 AM Central (drafts only, never sent)', maxHours: 204, real: d => n(d, 'made'), realLabel: 'an owner update draft was saved' },
  { key: 'tagging-selfcheck', label: 'Nightly self-check', when: 'daily about 4:15–5:15 AM Central (tests the tagger on a sample, sends nothing)', maxHours: 36, realLabel: 'ran' },
  { key: 'call-auto-tag', label: 'Phone bot & voicemail tagging', when: 'each time a call summary is saved', real: () => true, realLabel: 'a real call summary was tagged to a property' },

  // ── Every other scheduled job (they sign the log through withJobLog, src/lib/cron-log.ts). The limits for
  //    "produced nothing" come from the longest normal gaps in 60 days of live data (2026-12-03). ──
  sys('email-leads', 'Lead emails import (portals, website)', 'every 5 minutes', 3, 'a lead was imported', { failHours: 2, quietHours: 240, quietSay: 'No leads were imported from email' }),
  sys('gmail-replies', 'Filing emails onto contacts', 'every 10 minutes', 3, 'an email was filed', { failHours: 3, quietHours: 96, quietSay: 'No emails were filed onto contacts' }),
  sys('gmail-token-refresh', 'Keeping Gmail connected', 'every 30 minutes', 3, 'a connection was renewed', { failHours: 3 }),
  sys('talkroute-sync', 'Calls, voicemails and texts sync', 'every 15 minutes', 3, 'a new call or text came in', { failHours: 3, quietHours: 120, quietSay: 'No new calls or texts came into the call log' }),
  sys('talkroute-hours', 'After-hours phone switch', 'every hour', 3, 'the phones were switched', { failHours: 3 }),
  sys('lead-sla', 'Uncontacted-lead reminders', 'every 15 minutes', 3, 'a reminder went out', { failHours: 3 }),
  sys('mls-sync', 'MLS listings refresh', 'every 30 minutes', 3, 'a listing was refreshed', { failHours: 3, quietHours: 18, quietSay: 'No MLS listing has changed' }),
  sys('mls-reconcile', 'MLS sold/expired clean-up', 'daily about 5–6 AM Central', 54, 'a sold or expired listing was taken off the site', { failHours: 54, quietHours: 96, quietSay: 'No sold or expired listing was taken off the site' }),
  sys('broker-ingest', 'Property DB import (broker emails)', 'twice on weekdays, once on weekends', 30, 'a new property was added', { quietHours: 96, quietSay: 'No new properties came in from broker emails', quietNote: 'Can be normal over a holiday.' }),
  sys('campaigns', 'Campaign emails', 'every 15 minutes', 3, 'a campaign email was sent', { failHours: 3 }),
  sys('action-plans', 'Action plan steps', 'every 15 minutes', 3, 'a step was run', { failHours: 3 }),
  sys('scheduled-emails', 'Send-later emails', 'every 5 minutes', 3, 'a send-later email went out', { failHours: 2 }),
  sys('reply-scan', 'Marketing call-list refresh', 'every 15 minutes, about 5 AM–10 PM Central', 10, 'ran', { failHours: 3 }),
  sys('task-reminders', 'Morning task digest email', 'weekdays about 8–9 AM Central', 80, 'a task email was sent'),
  sys('esign-reminders', 'Signature reminders', 'daily about 9–10 AM Central', 30, 'a reminder was sent'),
  sys('lease-expirations', 'Lease-renewal call tasks', 'daily about 6–7 AM Central', 30, 'a call task was created'),
  sys('matchmaker', 'Tenant match emails', 'daily about 6:30–7:30 AM Central', 30, 'a match email was sent'),
  sys('market-report', 'Quarterly market report', 'checks daily, sends on the date you set', 30, 'the report was sent'),
  sys('listing-alerts', 'New-listing alerts to subscribers', 'daily about 3–4 AM Central', 30, 'an alert was sent'),
  sys('weekly-digest', 'Monday lead digest email', 'Mondays about 7–8 AM Central', 204, 'the digest was emailed'),
  sys('known-contact-summary', 'Overnight website-activity summary', 'Monday–Saturday about 8 AM Central', 54, 'a summary was emailed'),
  sys('campaign-call-digest', 'Morning call-list email to Brian', 'weekdays about 8–9 AM Central', 80, 'the email was sent'),
  sys('backup-watch', 'Nightly backup check', 'daily about 8–9 AM Central', 30, 'ran'),
  sys('integration-health', 'Property DB health check', 'every 3 hours', 8, 'ran'),
  sys('tracking-health', 'Email click-tracking check', 'every 6 hours', 14, 'ran'),
  sys('job-watch', 'Scheduled-job alerts (this check)', 'every hour', 3, 'an alert was sent'),
  sys('login-watch', 'Sign-in record', 'every 10 minutes', 3, 'a sign-in began or ended', { failHours: 3 }),
];

export const groupOf = (j: JobDef): JobGroup => j.group ?? 'tagging';

export type JobStatus = 'ok' | 'failed' | 'late' | 'quiet' | 'never' | 'waiting';
export type JobHealth = JobDef & {
  runs: { ran_at: string; ok: boolean; summary: string | null }[]; status: JobStatus; hoursSince: number | null;
  lastReal: { ran_at: string; summary: string | null } | null; note: string | null;
  /** When it last ran without a problem, and when it first signed the log (for the "since …" in an alert). */
  lastOkAt: string | null; firstRowAt: string | null;
};

const H = 3_600_000;
export type JobFacts = {
  /** Newest first. */
  rows: { ran_at: string; ok: boolean }[];
  lastRealAt: number | null;
  /** This job's oldest row. */
  firstRowAt: number | null;
  /** When its group started signing the log: before that there is no history, so a job with no rows is not "late" yet. */
  logStart: number | null;
};

/** Is this job healthy, right now? Pure, so the rules can be tested without a database. */
export function statusOf(def: JobDef, f: JobFacts, now: number): JobStatus {
  const last = f.rows[0];
  if (!last) return def.maxHours ? ((f.logStart && now - f.logStart > def.maxHours * 2 * H) ? 'late' : 'never') : 'waiting';
  const lastAt = Date.parse(last.ran_at);
  if (def.maxHours && now - lastAt > def.maxHours * H) return 'late';   // it has stopped running
  if (!last.ok) {
    if (!def.failHours) return 'failed';
    // Tolerate a blip: only a problem once there has been no good run for failHours.
    const good = f.rows.find(r => r.ok);
    const since = good ? Date.parse(good.ran_at) : Date.parse(f.rows[f.rows.length - 1].ran_at);
    if (now - since > def.failHours * H) return 'failed';
  }
  if (def.quietHours) {
    const base = f.lastRealAt ?? f.firstRowAt;
    if (base && now - base > def.quietHours * H) return 'quiet';
  }
  return 'ok';
}

/**
 * Status of scheduled jobs from the job log: did each run on schedule, did it fail, has it done something for real.
 * Read-only. `group` picks the original tagging jobs (default, the admin panel on the Listings page), the system
 * jobs, or all. Throws if the log cannot be read.
 */
export async function jobHealth(db: SupabaseClient, now = Date.now(), group: JobGroup | 'all' = 'tagging'): Promise<JobHealth[]> {
  const defs = JOBS.filter(j => group === 'all' || groupOf(j) === group);
  const sysKeys = JOBS.filter(j => groupOf(j) === 'system').map(j => j.key);
  const first = async (keys?: string[]) => {
    let q = db.from('crm_job_runs').select('ran_at').order('ran_at', { ascending: true }).limit(1);
    if (keys) q = q.in('job', keys);
    const { data, error } = await q;
    if (error) throw new Error(`job log read failed: ${error.message}`);
    return data?.[0]?.ran_at ? Date.parse(String(data[0].ran_at)) : null;
  };
  const [logStart, sysStart, tg] = await Promise.all([
    first(),
    defs.some(j => groupOf(j) === 'system') ? first(sysKeys) : Promise.resolve(null),
    // First day a second-touch draft can exist: 30 days after the earliest outreach mark that has not been drafted yet.
    defs.some(j => j.key === 'second-touch-drafts')
      ? db.from('crm_clients').select('targeted_at').not('targeted_listing_ids', 'eq', '{}').is('second_touch_drafted_at', null).not('targeted_at', 'is', null).order('targeted_at', { ascending: true }).limit(1).then(r => r.data)
      : Promise.resolve(null),
  ]);
  const firstDue = tg?.[0]?.targeted_at ? new Date(Date.parse(String(tg[0].targeted_at)) + 30 * 86_400_000) : null;

  return Promise.all(defs.map(async (j): Promise<JobHealth> => {
    const { data, error } = await db.from('crm_job_runs').select('ran_at, ok, summary, detail').eq('job', j.key).order('ran_at', { ascending: false }).limit(40);
    // A failed read must not look like "this job has no runs" — that would raise a false "never ran" alarm.
    if (error) throw new Error(`job log read failed for ${j.key}: ${error.message}`);
    const rows = data ?? [];
    const isReal = (r: { ok: unknown; detail: unknown }) => !!r.ok && (j.real ? j.real((r.detail as Record<string, unknown> | null) ?? null) : (r.detail as Record<string, unknown> | null)?.real === true);
    let realRow: { ran_at: unknown; summary: unknown } | undefined = rows.find(isReal);
    let firstRowAt: number | null = rows.length < 40 && rows.length ? Date.parse(String(rows[rows.length - 1].ran_at)) : null;
    if (j.quietHours && rows.length === 40) {
      // The last 40 lines do not reach back far enough for a slow limit (10 days of hourly lines): ask the log directly.
      const [r1, r2] = await Promise.all([
        realRow ? Promise.resolve(null) : db.from('crm_job_runs').select('ran_at, summary').eq('job', j.key).eq('ok', true).eq('detail->>real', 'true').order('ran_at', { ascending: false }).limit(1).then(r => r.data),
        db.from('crm_job_runs').select('ran_at').eq('job', j.key).order('ran_at', { ascending: true }).limit(1).then(r => r.data),
      ]);
      if (!realRow && r1?.[0]) realRow = r1[0];
      firstRowAt = r2?.[0]?.ran_at ? Date.parse(String(r2[0].ran_at)) : null;
    }
    const last = rows[0];
    const hoursSince = last ? Math.round(((now - Date.parse(String(last.ran_at))) / H) * 10) / 10 : null;
    const status = statusOf(j, {
      rows: rows.map(r => ({ ran_at: String(r.ran_at), ok: !!r.ok })),
      lastRealAt: realRow ? Date.parse(String(realRow.ran_at)) : null,
      firstRowAt,
      logStart: groupOf(j) === 'system' ? sysStart : logStart,
    }, now);
    const good = rows.find(r => r.ok);
    const note = j.key === 'second-touch-drafts' && firstDue ? `First drafts can be made on ${firstDue.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' })} (30 days after the first outreach mark).` : null;
    return {
      ...j, runs: rows.slice(0, 5).map(r => ({ ran_at: String(r.ran_at), ok: !!r.ok, summary: (r.summary as string | null) ?? null })), status, hoursSince,
      lastReal: realRow ? { ran_at: String(realRow.ran_at), summary: (realRow.summary as string | null) ?? null } : null, note,
      lastOkAt: good ? String(good.ran_at) : null, firstRowAt: firstRowAt ? new Date(firstRowAt).toISOString() : null,
    };
  }));
}

/** Tagging jobs that have gone quiet (or never ran although the log is old enough that they should have): what the nightly self-check turns red for. System jobs are watched by the hourly job-watch instead. */
export async function silentJobs(db: SupabaseClient): Promise<string[]> {
  const h = await jobHealth(db, Date.now(), 'tagging');
  return h.filter(j => j.maxHours && j.key !== 'tagging-selfcheck' && j.status === 'late').map(j => j.hoursSince === null ? `${j.label} has never run` : `${j.label} last ran ${Math.round((j.hoursSince ?? 0) / 24 * 10) / 10} days ago`);
}
