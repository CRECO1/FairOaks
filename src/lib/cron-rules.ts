// How each scheduled job's answer is read for the job log (crm_job_runs): did it work, did it do something real,
// or did it "succeed" without really working. Pure (no imports), so every rule can be tested without a database.
// The wrapper that uses this is src/lib/cron-log.ts; the watcher that reads the log is src/lib/job-watch.ts.

export type CronKey =
  | 'email-leads' | 'gmail-replies' | 'gmail-token-refresh' | 'talkroute-sync' | 'talkroute-hours' | 'lead-sla'
  | 'mls-sync' | 'mls-reconcile' | 'broker-ingest' | 'campaigns' | 'action-plans' | 'scheduled-emails' | 'reply-scan'
  | 'task-reminders' | 'esign-reminders' | 'lease-expirations' | 'matchmaker' | 'market-report' | 'listing-alerts'
  | 'weekly-digest' | 'known-contact-summary' | 'campaign-call-digest' | 'backup-watch' | 'integration-health'
  | 'tracking-health' | 'job-watch' | 'login-watch';

type Body = Record<string, unknown>;

/** Scheduled jobs that are deliberately NOT watched, and why. A test fails if a job in vercel.json is neither watched nor listed here. */
export const NOT_WATCHED: Record<string, string> = {
  'warmup': 'only keeps the server warm; nothing depends on its result',
  'prune-pageviews': 'housekeeping: deletes old website visit rows',
  'prune-uploads': 'housekeeping: deletes abandoned upload files',
  'purge-drive-trash': 'housekeeping: empties the Drive trash after its hold period',
  'digest-dedupe': 'weekly tidy-up; zero changes is the normal result',
  'property-dedupe': 'weekly tidy-up; zero changes is the normal result',
  'social-publish': 'social posting is not in use (nothing published since mid-2026)',
  'social-analytics': 'social posting is not in use',
  'secure-upload': 'reminders for secure upload links; rarely has anything to do',
};

export type CronRule = {
  /** Minutes between runs, for jobs that run more than once an hour. A quiet "nothing to do" run is then logged about once an hour. */
  every?: number;
  /** Did this run actually do something (not just "nothing to do")? */
  real?: (b: Body) => boolean;
  /** A 2xx answer that did not really work: the problem in plain words, or null. */
  soft?: (b: Body) => string | null;
  /** A run that did nothing on purpose (wrong hour, office closed): not logged at all. */
  skip?: (b: Body) => boolean;
  /** Health checks that report their own findings elsewhere: log only that they ran. '2xx' = any 2xx counts as ran; 'any' = so does a 5xx it returns on purpose. */
  heartbeat?: '2xx' | 'any';
  /** Plain words for the log line. Default: the counts. */
  say?: (b: Body) => string;
};

const num = (x: unknown) => { const v = Number(x ?? 0); return Number.isFinite(v) ? v : 0; };
const obj = (x: unknown): Body => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Body) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const errOf = (x: unknown): string | null => { const e = obj(x).error; return typeof e === 'string' && e ? e : null; };
const s = (v: number, one: string, many = `${one}s`) => `${v} ${v === 1 ? one : many}`;
const short = (t: string, max = 160) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);

export const CRON_RULES: Record<CronKey, CronRule> = {
  'email-leads': {
    every: 5, real: b => num(b.imported) > 0,
    say: b => (num(b.imported) > 0 ? `${s(num(b.imported), 'new lead')} imported from email` : 'No new lead emails'),
  },
  'gmail-replies': {
    every: 10, real: b => num(b.filed) + num(b.filedSent) > 0,
    soft: b => {
      if (b.connections === 0) return 'No Gmail mailbox is connected, so no email is being filed.';
      const errs = arr(b.errors).map(String);
      const dead = errs.filter(e => e.startsWith('token refresh failed for ')).map(e => e.replace('token refresh failed for ', ''));
      if (dead.length) return `Could not sign in to ${dead.length === 1 ? 'the mailbox' : `${dead.length} mailboxes`} ${dead.join(', ')} — Gmail needs to be reconnected.`;
      const refused = errs.find(e => /^(sent )?list /.test(e));
      return refused ? `Gmail refused a request (${short(refused, 80)}).` : null;
    },
    say: b => `${s(num(b.filed), 'reply', 'replies')} and ${s(num(b.filedSent), 'sent email')} filed from ${s(num(b.connections), 'mailbox', 'mailboxes')}`,
  },
  'gmail-token-refresh': { every: 30, real: b => num(b.refreshed) > 0, say: b => (num(b.total) > 0 ? `${num(b.refreshed)} of ${s(num(b.total), 'Gmail connection')} renewed${num(b.failed) > 0 ? `, ${num(b.failed)} failed` : ''}` : 'All Gmail connections are fresh') },
  'talkroute-sync': {
    every: 15, real: b => num(b.inserted) + num(obj(b.texts).inserted) > 0,
    soft: b => {
      if (b.callHistoryBlocked) return 'Talkroute refused the call history request (plan or billing), so new calls are not coming in.';
      for (const [k, label] of [['texts', 'texts'], ['tidy', 'call tidy-up'], ['voicemails', 'voicemail reading'], ['instant', 'missed-call email']] as const) {
        const e = errOf(b[k]); if (e) return `The ${label} step failed: ${short(e, 120)}`;
      }
      return null;
    },
    say: b => `${s(num(b.inserted), 'new call')}, ${s(num(obj(b.texts).inserted), 'new text')}`,
  },
  'talkroute-hours': {
    real: b => Object.values(obj(b.results)).some(r => 'changed_to' in obj(r)),
    soft: b => { const bad = Object.entries(obj(b.results)).find(([, r]) => errOf(r)); return bad ? `Could not switch the ${bad[0]} line: ${short(errOf(bad[1]) ?? '', 120)}` : null; },
    say: b => { const to = Object.values(obj(b.results)).map(r => obj(r).changed_to).find(Boolean); return to ? `Phones switched to the ${String(to)}` : `Phones already set for ${b.open ? 'open' : 'closed'} hours`; },
  },
  'lead-sla': {
    every: 15, real: b => num(b.sent) + num(obj(b.calls).sent) + num(obj(b.aged).created) > 0,
    soft: b => {
      const e = errOf(b.calls) ?? errOf(b.aged); if (e) return `Part of the uncontacted-lead check failed: ${short(e, 120)}`;
      return arr(b.results).some(r => String(obj(r).status ?? '').startsWith('send-failed')) ? 'A lead reminder email failed to send.' : null;
    },
    say: b => `${s(num(b.checked), 'lead')} checked, ${s(num(b.sent), 'reminder')} sent`,
  },
  'mls-sync': {
    every: 30, real: b => num(b.synced) > 0,
    soft: b => (num(b.failed) > 0 && num(b.synced) === 0 ? `${s(num(b.failed), 'MLS listing')} failed to save and none were saved.` : null),
    say: b => (num(b.synced) > 0 ? `${s(num(b.synced), 'MLS listing')} refreshed` : 'No MLS listings changed'),
  },
  'mls-reconcile': {
    real: b => num(b.retired) > 0,
    soft: b => {
      if (typeof b.aborted === 'string' && b.aborted) return `Stopped by its safety check, nothing was changed: ${short(b.aborted, 200)}`;
      return num(b.retire) > num(b.retired) ? `${num(b.retire) - num(b.retired)} of ${s(num(b.retire), 'sold or expired listing')} could not be taken off the site.` : null;
    },
    say: b => `${s(num(b.retired), 'sold or expired listing')} taken off the site`,
  },
  'broker-ingest': { real: b => num(b.inserted) > 0, say: b => `${s(num(b.inserted), 'new property', 'new properties')} from ${s(num(b.processed), 'broker email')}${b.timedOut ? ' (ran out of time, the rest go next run)' : ''}` },
  'campaigns': {
    every: 15, real: b => num(b.sent) > 0,
    soft: b => (num(b.failed) > 0 && num(b.sent) === 0 ? `${s(num(b.failed), 'campaign email')} failed to send and none went out.` : null),
    say: b => (num(b.processed) > 0 ? `${s(num(b.sent), 'campaign email')} sent${num(b.failed) ? `, ${num(b.failed)} failed` : ''}${num(b.deferred) ? `, ${num(b.deferred)} moved to the next business day` : ''}${num(b.held) ? `, ${num(b.held)} held` : ''}` : 'No campaign emails due'),
  },
  'action-plans': { every: 15, real: b => num(b.executed) > 0, say: b => (num(b.processed) > 0 ? `${s(num(b.executed), 'action plan step')} run` : 'No action plan steps due') },
  'scheduled-emails': {
    every: 5, real: b => num(b.sent) > 0,
    soft: b => (num(b.failed) > 0 ? `${s(num(b.failed), 'send-later email')} failed for good.` : null),
    say: b => (num(b.due) > 0 ? `${s(num(b.sent), 'send-later email')} sent${num(b.retry) ? `, ${num(b.retry)} will retry` : ''}` : 'No send-later emails due'),
  },
  'reply-scan': { every: 15, say: () => 'Call lists refreshed' },
  'task-reminders': {
    real: b => num(b.sent) > 0,
    soft: b => (arr(b.errors).length ? `${s(arr(b.errors).length, 'task email')} failed to send.` : null),
    say: b => `${s(num(b.sent), 'task email')} sent to ${s(num(b.total_agents), 'person', 'people')}`,
  },
  'esign-reminders': {
    real: b => num(b.reminded) > 0,
    soft: b => (arr(b.failed).length ? `${s(arr(b.failed).length, 'signature reminder')} failed to send.` : null),
    say: b => `${s(num(b.reminded), 'signature reminder')} sent`,
  },
  'lease-expirations': {
    real: b => num(b.commercial) + num(b.residential) + num(obj(b.rentRoll).created) > 0,
    soft: b => { const e = errOf(b.rentRoll); return e ? `The rent-roll part failed: ${short(e, 120)}` : null; },
    say: b => `${s(num(b.commercial) + num(b.residential) + num(obj(b.rentRoll).created), 'lease-renewal call task')} created`,
  },
  'matchmaker': {
    real: b => num(b.sent) > 0,
    soft: b => { const bad = arr(b.report).filter(r => obj(r).note === 'error').length; return bad ? `${s(bad, 'tenant match email')} failed.` : null; },
    say: b => (b.setup_needed ? 'Matchmaker is not set up' : `${s(num(b.sent), 'tenant match email')} sent`),
  },
  'market-report': {
    real: b => num(b.sent) > 0,
    soft: b => (arr(b.errors).length ? `${s(arr(b.errors).length, 'market report email')} failed to send.` : null),
    say: b => (b.armed === false ? 'No market report is due today' : `${num(b.sent)} of ${s(num(b.total), 'market report email')} sent${num(b.held_back) > 0 ? `, ${num(b.held_back)} held back (domain cannot receive email)` : ''}`),
  },
  'listing-alerts': { real: b => num(b.sent) > 0, soft: b => (num(b.failed) > 0 ? `${s(num(b.failed), 'new-listing alert')} failed to send.` : null), say: b => `${s(num(b.sent), 'new-listing alert')} sent` },
  'weekly-digest': { real: b => b.sent === true, say: () => 'Monday lead digest emailed' },
  'known-contact-summary': {
    real: b => num(b.sent) > 0, skip: b => b.reason === 'closed',
    soft: b => (num(b.contacts) > 0 && num(b.sent) === 0 ? 'There was overnight website activity to report but no email went out.' : null),
    say: b => (num(b.sent) > 0 ? `${s(num(b.sent), 'summary email')} sent about ${s(num(b.contacts), 'contact')}` : 'No overnight website activity to report'),
  },
  'campaign-call-digest': { real: b => num(b.new) > 0, say: b => (num(b.new) > 0 ? `Call-list email sent with ${s(num(b.new), 'new name')}` : 'Nobody new on the call lists') },
  'backup-watch': { heartbeat: '2xx', say: b => (b.alerted ? 'Backup problem found; alert sent' : 'Backup looked fine') },
  'integration-health': { heartbeat: '2xx', say: b => `Checked the Property DB import: ${String(b.status ?? 'done')}` },
  'tracking-health': { heartbeat: 'any', say: b => `Checked email click tracking: ${String(b.status ?? 'done')}` },
  'job-watch': {
    real: b => num(b.emailed) + num(b.pushed) > 0,
    soft: b => (b.delivery === 'failed' ? 'Found a problem but neither the email nor the phone alert could be sent.' : null),
    say: b => {
      const keys = typeof b.keys === 'string' && b.keys ? `: ${short(b.keys, 240)}` : '';
      if (b.watchOnly) return num(b.wouldAlert) > 0 ? `Watch-only, nothing sent. Would have alerted on${keys}` : `Watch-only: ${s(num(b.problems), 'problem')} open, nothing new to alert on`;
      return num(b.emailed) + num(b.pushed) > 0 ? `Alert sent${keys}` : `${s(num(b.problems), 'problem')} open, nothing new to send`;
    },
  },
  'login-watch': {
    every: 10, real: b => num(b.added) + num(b.ended) + num(b.noticed) > 0,
    say: b => {
      const gate = b.gate === 'ok' ? ' · cut-off rule on' : '';
      if (b.ready === false) return `Waiting for the database step: nothing is recorded yet${gate}`;
      const notes = num(b.noticed) > 0 ? `; ${s(num(b.noticed), 'notice')} ${num(b.emailed) > 0 ? 'emailed' : b.notices_on ? 'noted, the email could not be sent' : 'noted (emails are off)'}` : '';
      return `${s(num(b.live), 'open sign-in')}: ${num(b.added)} new, ${num(b.ended)} ended${notes}${gate}`;
    },
    soft: b => (typeof b.gate_problem === 'string' && b.gate_problem
      ? `The rule that cuts off a paused or signed-out login has a problem: ${b.gate_problem}`
      : b.notices_on === true && num(b.noticed) > 0 && num(b.emailed) === 0 ? 'A sign-in notice was due but the email could not be sent.' : null),
  },
};

export type RunRecord = { ok: boolean; real: boolean; summary: string; detail: Record<string, number | boolean> };

/** Top-level numbers and true/false only (plus one level down, and the length of lists): job answers carry lead ids and addresses that must not be copied into the log. */
export function countsOf(b: Body): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  const put = (k: string, v: unknown) => {
    if (Object.keys(out).length >= 40) return;
    if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') out[k] = v;
  };
  for (const [k, v] of Object.entries(b)) {
    if (Array.isArray(v)) put(`${k}_count`, v.length);
    else if (v && typeof v === 'object') for (const [k2, v2] of Object.entries(v as Body)) put(`${k}.${k2}`, v2);
    else put(k, v);
  }
  return out;
}

const defaultSay = (b: Body) => {
  const parts = Object.entries(b).filter(([, v]) => typeof v === 'number').slice(0, 5).map(([k, v]) => `${k} ${v}`);
  return parts.length ? parts.join(' · ') : 'Ran';
};

/**
 * Turn one run into a job-log line, or null when it should not be logged (not signed in, a dry run, a run that
 * skipped on purpose, or one of the many quiet runs of a job that fires several times an hour).
 */
export function classifyRun(key: CronKey, run: { status: number; body: Body; threw?: string | null; at: Date; dry?: boolean }): RunRecord | null {
  const rule = CRON_RULES[key];
  const b = run.body ?? {};
  if (run.threw != null) return { ok: false, real: false, summary: `Crashed: ${short(run.threw, 300)}`, detail: { real: false, http: 500 } };
  if (run.status === 401) return null;
  if (run.dry || b.dry === true || b.dryRun === true) return null;
  const detail = (real: boolean) => ({ ...countsOf(b), real, http: run.status });
  const failed = (why: string): RunRecord => ({ ok: false, real: false, summary: short(why, 380), detail: detail(false) });
  const say = () => { try { return (rule.say ?? defaultSay)(b); } catch { return defaultSay(b); } };

  if (rule.heartbeat) {
    if (run.status >= 300 && rule.heartbeat !== 'any') return failed(`Failed (HTTP ${run.status})${typeof b.error === 'string' ? `: ${b.error}` : ''}`);
    return { ok: true, real: false, summary: say(), detail: detail(false) };
  }
  if (run.status < 200 || run.status >= 300) return failed(`Failed (HTTP ${run.status})${typeof b.error === 'string' ? `: ${b.error}` : typeof b.detail === 'string' ? `: ${b.detail}` : ''}`);
  if (rule.skip?.(b)) return null;
  if (typeof b.skipped === 'string') {
    if (/not set|not configured|missing/i.test(b.skipped)) return failed(`Switched off: a setting is missing (${b.skipped}).`);
    return null;   // skipped for an ordinary reason (wrong hour): nothing to log
  }
  let soft: string | null = null;
  try { soft = rule.soft?.(b) ?? null; } catch { soft = null; }
  if (soft) return failed(soft);
  if (b.ok === false) {
    const why = [b.error, b.detail, b.problem].find(x => typeof x === 'string' && x) as string | undefined;
    return failed(why ? `Reported a problem: ${why}` : 'Reported a problem.');
  }
  let real = false;
  try { real = rule.real?.(b) ?? false; } catch { real = false; }
  // Keep the log readable: a job that fires every few minutes writes its "nothing to do" line about once an hour.
  if (!real && rule.every && rule.every < 60 && run.at.getUTCMinutes() >= rule.every) return null;
  return { ok: true, real, summary: say(), detail: detail(real) };
}
