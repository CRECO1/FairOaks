import { Resend } from 'resend';
import type { SupabaseClient } from '@supabase/supabase-js';
import { jobHealth, JOBS, type JobHealth } from '@/lib/job-health';
import { backupProblem, type BackupRow } from '@/lib/backup-rules';
import { gmailRefreshKey } from '@/lib/broker-ingest/gmail';
import { sendMonitored } from '@/lib/integration-alert';
import { sendPushToProfiles, superAdminIds, crmLink } from '@/lib/push';
import { ALERT_INBOX } from '@/lib/call-sla';
import { compose, decideAlerts, isNight, problemFor, pushText, type Problem, type WatchState } from '@/lib/job-watch-rules';

/**
 * The hourly job watch: tells the OWNER, by phone alert and email, when a scheduled job has failed, stopped,
 * or produced nothing for too long. Rules (what is a problem, when to repeat, the overnight hold) are in
 * src/lib/job-watch-rules.ts; the log it reads is written by withJobLog (src/lib/cron-log.ts).
 *
 * Until ALERTS_FROM it only watches: it works everything out and writes what it WOULD have sent into its own
 * job-log line, but sends nothing and remembers nothing. That gives a few days of real data to remove any
 * false alarm before the first alert. The dashboard card and the backup alarm are live from day one.
 */
export const ALERTS_FROM = '2026-12-07T13:00:00Z';   // Monday Dec 7, 7 AM Central

const STATE = 'job_watch:';
const LOCK = `${STATE}_lock`;
const SITE = 'https://www.fairoaksrealtygroup.com';
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Everything that is wrong right now, worked out fresh from the logs (no memory of earlier alerts). Throws if the job log cannot be read. */
export async function findProblems(db: SupabaseClient, now = Date.now(), known?: JobHealth[]): Promise<Problem[]> {
  const [jobs, stuck, mail, backup] = await Promise.all([
    known ? Promise.resolve(known) : jobHealth(db, now, 'all'),
    stuckSendLater(db, now).catch(() => null),
    deadMailboxes(db, now).catch(() => [] as Problem[]),
    backupTrouble(db, now).catch(() => null),
  ]);
  const out = jobs.map(j => problemFor(j, now)).filter((p): p is Problem => !!p);
  if (stuck) out.push(stuck);
  out.push(...mail);
  if (backup) out.push(backup);
  return out;
}

/** Send-later emails whose time passed 30+ minutes ago and are still waiting: the sender has stopped. */
async function stuckSendLater(db: SupabaseClient, now: number): Promise<Problem | null> {
  const { data } = await db.from('crm_scheduled_emails').select('send_at').eq('status', 'pending').lt('send_at', new Date(now - 30 * 60_000).toISOString()).order('send_at', { ascending: true }).limit(50);
  if (!data?.length) return null;
  const first = String(data[0].send_at);
  const when = new Date(first).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', minute: '2-digit' }).replace(',', '');
  return { key: 'send-later', label: 'Send-later emails', kind: 'stuck', alert: true, since: first, sentence: `${data.length === 1 ? 'A send-later email is' : `${data.length}${data.length === 50 ? '+' : ''} send-later emails are`} stuck: due since ${when} and not sent.` };
}

/** A team mailbox Google has stopped accepting: marked in error by the token refresh AND its token ran out over an hour ago (so one Google hiccup is not an alarm). */
async function deadMailboxes(db: SupabaseClient, now: number): Promise<Problem[]> {
  const { data: conns } = await db.from('gmail_connections').select('id, user_id, gmail_email, expires_at');
  if (!conns?.length) return [];
  const { data: health } = await db.from('crm_integration_status').select('id, last_status').in('id', conns.map(c => gmailRefreshKey(String(c.id))));
  const bad = new Set((health ?? []).filter(h => h.last_status === 'error').map(h => String(h.id)));
  const dead = conns.filter(c => bad.has(gmailRefreshKey(String(c.id))) && c.expires_at && now - Date.parse(String(c.expires_at)) > 3_600_000);
  if (!dead.length) return [];
  const { data: profs } = await db.from('crm_profiles').select('id, first_name').in('id', dead.map(c => String(c.user_id)));
  const name = new Map((profs ?? []).map(p => [String(p.id), String(p.first_name ?? '').trim()]));
  return dead.map(c => {
    const who = name.get(String(c.user_id)) || String(c.gmail_email ?? 'A team member');
    return { key: `gmail:${c.id}`, label: `${who}'s Gmail connection`, kind: 'gmail' as const, alert: true, since: String(c.expires_at),
      sentence: `${who}'s Gmail connection has stopped (${c.gmail_email}). Their emails are not being filed, and CRM email from that address will not send, until it is reconnected in the CRM.` };
  });
}

/** The nightly backup, by the same rule as the backup alarm. Card only: backup-watch already phones the owner about it each morning. */
async function backupTrouble(db: SupabaseClient, now: number): Promise<Problem | null> {
  const { data, error } = await db.from('crm_backup_runs').select('id, started_at, ok, failed').order('started_at', { ascending: false }).order('id', { ascending: false }).limit(60);
  if (error) return null;
  const p = backupProblem((data ?? []) as BackupRow[], now);
  return p ? { key: 'backup', label: 'Nightly backup', kind: 'backup', alert: false, sentence: p.sentence, since: null } : null;
}

async function loadState(db: SupabaseClient): Promise<Record<string, WatchState>> {
  const { data, error } = await db.from('crm_integration_status').select('id, last_status, last_alert_at').like('id', `${STATE}%`);
  if (error) throw new Error(`could not read what was already alerted: ${error.message}`);
  const out: Record<string, WatchState> = {};
  for (const r of data ?? []) {
    if (r.id === LOCK) continue;
    out[String(r.id).slice(STATE.length)] = { status: String(r.last_status ?? 'ok'), alertedAt: r.last_alert_at ? Date.parse(String(r.last_alert_at)) : null };
  }
  return out;
}

/** Only one run sends at a time (the hourly cron, or the nightly self-check standing in for it). */
async function claim(db: SupabaseClient, now: number): Promise<boolean> {
  const iso = new Date(now).toISOString();
  const { data: row } = await db.from('crm_integration_status').select('updated_at').eq('id', LOCK).maybeSingle();
  if (!row) { const { error } = await db.from('crm_integration_status').insert([{ id: LOCK, last_status: 'ok', updated_at: iso }]); return !error; }
  if (now - Date.parse(String(row.updated_at)) < 10 * 60_000) return false;
  const { data } = await db.from('crm_integration_status').update({ updated_at: iso }).eq('id', LOCK).eq('updated_at', row.updated_at).select('id');
  return !!data?.length;
}

const labelFor = (key: string) => JOBS.find(j => j.key === key)?.label ?? (key === 'send-later' ? 'Send-later emails' : key.startsWith('gmail:') ? 'A Gmail connection' : key);

function emailHtml(news: Problem[], others: Problem[], cleared: string[], now: number): string {
  const li = (p: Problem) => `<li style="margin:0 0 10px"><strong>${esc(p.label)}</strong><br><span style="color:#444">${esc(p.sentence)}</span></li>`;
  const when = new Date(now).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `
  <div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;color:#1A1A1A">
    <div style="background:#1A1A1A;color:#fff;padding:16px 20px;border-bottom:3px solid #C9922C"><strong style="font-size:16px">${news.length ? 'CRM: something needs a look' : 'CRM: back to normal'}</strong></div>
    <div style="padding:20px;border:1px solid #E8E5E0;border-top:0;font-size:14px;line-height:1.5">
      ${news.length ? `<p style="margin:0 0 10px">A scheduled job in the CRM has failed, stopped, or produced nothing for longer than is normal:</p><ul style="margin:0 0 14px;padding-left:20px">${news.map(li).join('')}</ul>` : ''}
      ${cleared.length ? `<p style="margin:0 0 6px;color:#166534"><strong>Working again:</strong> ${cleared.map(esc).join(', ')}.</p>` : ''}
      ${others.length ? `<p style="margin:14px 0 6px;color:#555">Also still open (you were already told):</p><ul style="margin:0 0 14px;padding-left:20px;color:#555">${others.map(li).join('')}</ul>` : ''}
      <p style="margin:16px 0 0"><a href="${SITE}${crmLink('dashboard')}" style="display:inline-block;padding:10px 18px;background:#C9922C;color:#1A1A1A;text-decoration:none;border-radius:6px;font-weight:bold">Open the CRM</a></p>
      <p style="margin:16px 0 0;font-size:12px;color:#888">Checked ${esc(when)} Central. You get one alert when a problem starts, one reminder a day while it lasts, and one note when it is over. Phone alerts found overnight wait until 7 AM; this email does not. The full list is under System health in the CRM.</p>
    </div>
  </div>`;
}

export type WatchReport = {
  ok: boolean; problems: number; wouldAlert: number; keys: string; cleared: number; watchOnly: boolean; night: boolean; dry: boolean;
  emailed: number; pushed: number; delivery?: 'sent' | 'failed' | 'busy' | 'none'; sentences: string[];
};

/** One pass of the watch. `dry` works everything out and sends nothing. Throws only if the logs cannot be read. */
export async function runJobWatch(db: SupabaseClient, opts: { now?: number; dry?: boolean } = {}): Promise<WatchReport> {
  const now = opts.now ?? Date.now();
  const all = await findProblems(db, now);
  const prev = await loadState(db);
  const known = new Set<string>([...JOBS.map(j => j.key), 'send-later']);
  const night = isNight(now);
  const d = decideAlerts(prev, all, now, { night, isKnown: k => known.has(k) || k.startsWith('gmail:') });
  const watchOnly = now < Date.parse(ALERTS_FROM);
  const keys = [...new Set([...d.email, ...d.push].map(p => p.key))];
  const report: WatchReport = {
    ok: true, problems: all.length, wouldAlert: keys.length, keys: keys.join(', '), cleared: d.cleared.length, watchOnly, night, dry: !!opts.dry,
    emailed: 0, pushed: 0, delivery: 'none', sentences: compose(all, now).map(p => p.sentence),
  };
  if (opts.dry || watchOnly) return report;

  const clearedLabels = d.cleared.map(c => labelFor(c.key));
  const toEmail = compose(d.email, now);
  const toPush = compose(d.push, now);
  const pushCleared = night ? [] : d.cleared.filter(c => c.pushed).map(c => labelFor(c.key));
  const text = pushText(toPush, pushCleared);
  const wantEmail = toEmail.length > 0 || clearedLabels.length > 0;

  if (wantEmail || text) {
    if (!(await claim(db, now))) return { ...report, delivery: 'busy' };
    let delivered = false;
    // New problems and reminders must reach the owner by at least one channel. A phone alert that only follows up
    // an email already sent overnight, or a "back to normal" note, is not retried if it cannot be delivered.
    const mustReach = d.email.length > 0;
    const admins = await superAdminIds(db);
    if (wantEmail) {
      const { data: profs } = await db.from('crm_profiles').select('email').in('id', admins.length ? admins : ['-']);
      const to = [...new Set((profs ?? []).map(p => String(p.email ?? '').trim().toLowerCase()).filter(Boolean).map(e => ALERT_INBOX[e] ?? e))];
      const commercialKey = process.env.RESEND_API_KEY_COMMERCIAL;
      const key = (commercialKey || process.env.RESEND_API_KEY || '').replace(/[\r\n\s]+$/, '');
      if (to.length && key) {
        const alertedKeys = new Set(d.email.map(p => p.key));
        const others = compose(all.filter(p => !alertedKeys.has(p.key)), now);
        const subject = toEmail.length
          ? `CRM alert: ${toEmail[0].label}${toEmail.length > 1 ? ` and ${toEmail.length - 1} more` : ''}`
          : `CRM: ${clearedLabels.join(', ')} ${clearedLabels.length === 1 ? 'is' : 'are'} working again`;
        const res = await sendMonitored(new Resend(key), {
          from: commercialKey ? 'CRECO CRM <noreply@crecotx.com>' : 'Fair Oaks Realty Group <noreply@fairoaksrealtygroup.com>',
          to, subject: subject.slice(0, 180), html: emailHtml(toEmail, others, clearedLabels, now),
        }, 'job_watch_alerts', { label: 'Scheduled-job alert' });
        if (res.ok) { delivered = true; report.emailed = to.length; }
      } else console.error('[job-watch] no owner email address or no mail key; the email was not sent');
    }
    if (text) {
      const r = await sendPushToProfiles(admins, { title: text.title, body: text.body, url: crmLink('dashboard'), tag: 'job-watch', category: 'mentions', businessUnit: 'commercial' }, { ignoreCategory: true, db });
      if (r.sent > 0) { delivered = true; report.pushed = r.sent; }
    }
    // Nothing got out: remember nothing, so the next run tries again instead of believing the owner was told.
    if (mustReach && !delivered) return { ...report, ok: false, delivery: 'failed' };
    report.delivery = delivered ? 'sent' : 'none';
  }

  const iso = new Date(now).toISOString();
  const rows = Object.entries(d.next).map(([key, s]) => ({ id: `${STATE}${key}`, last_status: s.status, last_alert_at: s.alertedAt ? new Date(s.alertedAt).toISOString() : null, updated_at: iso }));
  if (rows.length) { const { error } = await db.from('crm_integration_status').upsert(rows); if (error) console.error('[job-watch] could not save what was alerted:', error.message); }
  if (d.drop.length) await db.from('crm_integration_status').delete().in('id', d.drop.map(k => `${STATE}${k}`));
  return report;
}

/**
 * Who watches the watcher: called by two other daily jobs (the 4 AM self-check and the 8 AM backup check). If the
 * hourly watch has not signed the log for 3+ hours, run it from here so its alerts still go out, and say so.
 * Returns null when the hourly watch is running normally.
 */
export async function standInIfWatchLate(db: SupabaseClient, now = Date.now()): Promise<string | null> {
  const { data, error } = await db.from('crm_job_runs').select('ran_at').eq('job', 'job-watch').order('ran_at', { ascending: false }).limit(1);
  if (error) return null;
  const last = data?.[0]?.ran_at ? Date.parse(String(data[0].ran_at)) : 0;
  if (now - last <= 3 * 3_600_000) return null;
  const r = await runJobWatch(db, { now });
  return `the hourly job watch had not run ${last ? `since ${new Date(last).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', minute: '2-digit' })} Central` : 'yet'}; ran it from here (${r.problems} open, ${r.emailed + r.pushed > 0 ? 'alert sent' : r.watchOnly ? 'watch-only' : 'nothing new to send'})`;
}
