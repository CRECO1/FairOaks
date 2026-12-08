// The job watch: how a scheduled job's answer is logged, when a job counts as failing / stopped / producing nothing,
// and when the owner is told. Run: npx tsx scripts/job-watch.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyRun, countsOf, CRON_RULES, NOT_WATCHED, type CronKey } from '../src/lib/cron-rules';
import { JOBS, groupOf, statusOf, type JobDef, type JobFacts, type JobHealth } from '../src/lib/job-health';
import { compose, decideAlerts, fmtWhen, isNight, problemFor, pushText, COLLAPSE_AT, type Problem, type WatchState } from '../src/lib/job-watch-rules';

const H = 3_600_000;
const NOW = Date.parse('2026-12-03T18:00:00Z');   // Thursday noon Central
const ago = (hours: number) => new Date(NOW - hours * H).toISOString();
const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 18, minute, 5));
const run = (key: CronKey, body: Record<string, unknown>, o: { status?: number; minute?: number; threw?: string; dry?: boolean } = {}) =>
  classifyRun(key, { status: o.status ?? 200, body, threw: o.threw ?? null, at: at(o.minute ?? 0), dry: o.dry });

// ═══ 1. Reading a job's answer for the log ═══
assert.equal(run('mls-sync', { error: 'Unauthorized' }, { status: 401 }), null, 'a request without the password is never logged');
assert.equal(run('mls-sync', { synced: 5 }, { dry: true }), null, 'a ?dry=1 run is never logged');
assert.equal(run('weekly-digest', { ok: true, dryRun: true }), null, 'a dry run reported in the answer is never logged');
assert.equal(run('campaign-call-digest', { ok: true, dry: true, new: 3 }), null);

const crashed = run('mls-sync', {}, { threw: 'SABOR 503' })!;
assert.equal(crashed.ok, false); assert.match(crashed.summary, /^Crashed: SABOR 503/);
const http500 = run('mls-sync', { error: 'MLS sync failed.' }, { status: 500 })!;
assert.equal(http500.ok, false); assert.equal(http500.summary, 'Failed (HTTP 500): MLS sync failed.');

// A job that fires every few minutes writes "nothing to do" about once an hour; real work and failures always.
assert.equal(run('mls-sync', { synced: 0, failed: 0, total: 0 }, { minute: 30 }), null, 'quiet half-hour run: not logged');
const quietTop = run('mls-sync', { synced: 0, failed: 0, total: 0 }, { minute: 0 })!;
assert.deepEqual([quietTop.ok, quietTop.real, quietTop.summary], [true, false, 'No MLS listings changed']);
const real = run('mls-sync', { synced: 93, failed: 0, total: 93 }, { minute: 30 })!;
assert.deepEqual([real.ok, real.real, real.summary, real.detail.real], [true, true, '93 MLS listings refreshed', true]);
assert.equal(run('email-leads', { ok: true, status: 'ok', imported: 0 }, { minute: 5 }), null);
assert.ok(run('email-leads', { ok: true, status: 'ok', imported: 0 }, { minute: 4 }), 'every-5-minutes job: the :00 to :04 run is the hourly line');
assert.equal(run('scheduled-emails', { due: 1, sent: 0, retry: 0, failed: 1 }, { minute: 35 })!.ok, false, 'a failure is logged at any minute');
// Jobs that run hourly or less are always logged.
assert.ok(run('talkroute-hours', { ok: true, open: true, results: { main: { unchanged: 'team' } } }, { minute: 5 }));
assert.ok(run('task-reminders', { sent: 0, total_agents: 0, errors: [] }, { minute: 37 }));

// "Succeeded" without really working.
const aborted = run('mls-reconcile', { ourActive: 9000, saborActive: 100, expected: 9000, retire: 0, retired: 0, aborted: 'fetched 100 of 9000 expected' })!;
assert.equal(aborted.ok, false); assert.match(aborted.summary, /^Stopped by its safety check, nothing was changed: fetched 100/);
assert.equal(run('mls-reconcile', { retire: 40, retired: 25 })!.ok, false, 'some listings could not be retired');
assert.equal(run('mls-reconcile', { retire: 40, retired: 40 })!.real, true);
assert.equal(run('talkroute-sync', { ok: true, inserted: 0, callHistoryBlocked: true, texts: {} })!.ok, false);
assert.match(run('talkroute-sync', { ok: true, inserted: 0, texts: { error: 'boom' } })!.summary, /^The texts step failed: boom/);
assert.equal(run('talkroute-sync', { ok: true, inserted: 0, updated: 12, texts: { inserted: 0 } }, { minute: 15 }), null, '"updated" alone is not real work');
assert.equal(run('talkroute-sync', { ok: true, inserted: 0, updated: 12, texts: { inserted: 2 } }, { minute: 15 })!.real, true);
assert.match(run('talkroute-sync', { skipped: 'TALKROUTE_API_KEY not set' })!.summary, /^Switched off: a setting is missing/);
assert.equal(run('listing-alerts', { skipped: 'RESEND_API_KEY not configured' })!.ok, false);
assert.equal(run('weekly-digest', { skipped: 'not 8 am or 4 pm Central (hour 9)' }), null, 'skipped for an ordinary reason: nothing to log');
assert.equal(run('known-contact-summary', { sent: 0, contacts: 0, reason: 'closed' }), null, 'office closed: nothing to log');
assert.equal(run('known-contact-summary', { sent: 0, contacts: 4 })!.ok, false, 'had something to report and sent nothing');
assert.match(run('gmail-replies', { ok: true, connections: 3, filed: 2, filedSent: 0, errors: ['token refresh failed for brian@example.com'] })!.summary, /^Could not sign in to the mailbox brian@example.com/);
assert.equal(run('gmail-replies', { ok: true, connections: 3, filed: 1, filedSent: 0, errors: ['attachments abc: too big'] }, { minute: 10 })!.ok, true, 'one attachment problem is not a failed run');
assert.equal(run('gmail-replies', { ok: true, connections: 0, filed: 0 })!.ok, false);
assert.equal(run('task-reminders', { sent: 2, total_agents: 3, errors: ['x@example.com'] })!.ok, false);
assert.equal(run('esign-reminders', { checked: 2, reminded: 1, details: [], failed: [{ to: 'a', error: 'b' }] })!.ok, false);
assert.equal(run('campaigns', { processed: 3, sent: 0, failed: 3, deferred: 0, held: 0 })!.ok, false);
assert.equal(run('campaigns', { processed: 3, sent: 2, failed: 1 }, { minute: 45 })!.ok, true, 'some sent: a campaign-level matter, not a broken job');
assert.equal(run('lead-sla', { checked: 2, sent: 0, results: [{ id: 'lead-1', status: 'send-failed: 429' }], calls: {}, aged: {} })!.ok, false);
assert.equal(run('market-report', { ok: true, armed: false })!.summary, 'No market report is due today');
assert.equal(run('market-report', { ok: false, error: 'none of the 40 market report emails could be sent; the send date was put back', sent: 0, total: 40, errors: 40 })!.ok, false);
assert.equal(run('reply-scan', { ok: false, error: 'timeout', ms: 5 })!.summary, 'Reported a problem: timeout');
assert.equal(run('matchmaker', { setup_needed: true, sent: 0 })!.ok, true, 'not set up is not a failure');
assert.equal(run('email-leads', { ok: false, status: 'degraded', detail: '3 message(s) failed to import this run', imported: 0 })!.ok, false);

// Health checks report their own findings elsewhere: the log only says they ran.
assert.equal(run('backup-watch', { ok: false, alerted: true, problem: 'x' })!.ok, true);
assert.equal(run('backup-watch', { error: 'Internal error' }, { status: 500 })!.ok, false, 'but a real error is still a failure');
assert.equal(run('tracking-health', { ok: false, status: 'error' }, { status: 500 })!.ok, true, 'this check answers 500 on purpose when it finds trouble');
assert.equal(run('integration-health', { status: 'warn', alerted: true })!.ok, true);
assert.equal(run('job-watch', { ok: false, delivery: 'failed', problems: 1 })!.ok, false);
assert.match(run('job-watch', { ok: true, watchOnly: true, problems: 2, wouldAlert: 2, keys: 'mls-sync, gmail-replies' })!.summary, /^Watch-only, nothing sent\. Would have alerted on: mls-sync, gmail-replies/);

// Nothing personal is copied into the log: numbers and true/false only.
const d = countsOf({ checked: 2, ok: true, name: 'Pat Lee', results: [{ id: 'lead-1', email: 'pat@example.com' }], calls: { sent: 1, to: 'pat@example.com' }, deep: { a: { b: 1 } } });
assert.deepEqual(d, { checked: 2, ok: true, results_count: 1, 'calls.sent': 1 });
for (const v of Object.values(run('lead-sla', { checked: 1, sent: 1, results: [{ id: 'x', status: 'level1-sent' }], calls: { sent: 0 }, aged: { created: 0 } })!.detail)) assert.ok(typeof v === 'number' || typeof v === 'boolean');

// ═══ 2. Is a job healthy? ═══
const def = (over: Partial<JobDef> = {}): JobDef => ({ key: 'x', label: 'X', when: 'hourly', realLabel: 'ran', maxHours: 3, ...over });
const facts = (over: Partial<JobFacts> = {}): JobFacts => ({ rows: [], lastRealAt: null, firstRowAt: null, logStart: null, ...over });
const row = (hoursAgo: number, ok = true) => ({ ran_at: ago(hoursAgo), ok });
assert.equal(statusOf(def(), facts({ rows: [row(1)] }), NOW), 'ok');
assert.equal(statusOf(def(), facts({ rows: [row(4)] }), NOW), 'late', 'no run for longer than is normal: it has stopped');
assert.equal(statusOf(def(), facts({ rows: [row(4, false)] }), NOW), 'late', 'stopped beats failed');
assert.equal(statusOf(def(), facts({ rows: [row(1, false), row(2)] }), NOW), 'failed', 'without a tolerance one failed run is a problem');
// New job, no history yet: not an alarm on day one.
assert.equal(statusOf(def(), facts(), NOW), 'never');
assert.equal(statusOf(def(), facts({ logStart: NOW - 5 * H }), NOW), 'never', 'its group only started logging 5 hours ago');
assert.equal(statusOf(def(), facts({ logStart: NOW - 7 * H }), NOW), 'late', 'twice its normal gap with nothing at all');
assert.equal(statusOf(def({ maxHours: undefined }), facts(), NOW), 'waiting', 'an event-driven job has no schedule to miss');
// One blip is not an alarm for a job that runs many times an hour.
const blip = def({ failHours: 3 });
assert.equal(statusOf(blip, facts({ rows: [row(0.5, false), row(1)] }), NOW), 'ok', 'a good run an hour ago');
assert.equal(statusOf(blip, facts({ rows: [row(0.1, false), row(1, false), row(2, false), row(2.9)] }), NOW), 'ok');
assert.equal(statusOf(blip, facts({ rows: [row(0.1, false), row(1, false), row(2, false), row(3.1)] }), NOW), 'failed', 'no good run for over 3 hours');
assert.equal(statusOf(blip, facts({ rows: [row(0.1, false), row(1, false)] }), NOW), 'ok', 'only failures so far, but for one hour');
assert.equal(statusOf(blip, facts({ rows: [row(0.1, false), row(3.5, false)] }), NOW), 'failed');
// Runs fine but produces nothing.
const quiet = def({ quietHours: 18 });
assert.equal(statusOf(quiet, facts({ rows: [row(0.5)], lastRealAt: NOW - 2 * H }), NOW), 'ok');
assert.equal(statusOf(quiet, facts({ rows: [row(0.5)], lastRealAt: NOW - 19 * H }), NOW), 'quiet');
assert.equal(statusOf(quiet, facts({ rows: [row(0.5)], firstRowAt: NOW - 10 * H }), NOW), 'ok', 'no real work yet, but it has only been logging 10 hours');
assert.equal(statusOf(quiet, facts({ rows: [row(0.5)], firstRowAt: NOW - 19 * H }), NOW), 'quiet');
assert.equal(statusOf(def(), facts({ rows: [row(0.5)], lastRealAt: NOW - 900 * H }), NOW), 'ok', 'no limit set: an idle job is fine');
// The limits agreed with the owner (from 60 days of live data).
const lim = (k: string) => JOBS.find(j => j.key === k)!;
assert.deepEqual(['mls-sync', 'mls-reconcile', 'broker-ingest', 'talkroute-sync', 'gmail-replies', 'email-leads'].map(k => lim(k).quietHours), [18, 96, 96, 120, 96, 240]);
assert.equal(JOBS.filter(j => j.quietHours).length, 6, 'only jobs that normally always have work get a "produced nothing" limit');
for (const k of ['campaigns', 'action-plans', 'esign-reminders', 'matchmaker', 'market-report']) assert.equal(lim(k).quietHours, undefined, `${k} is often idle for good reason`);
// MLS clean-up: two missed or failed days running, not one.
assert.equal(statusOf(lim('mls-reconcile'), facts({ rows: [row(1, false), row(25)], lastRealAt: NOW - 25 * H }), NOW), 'ok', 'one skipped day');
assert.equal(statusOf(lim('mls-reconcile'), facts({ rows: [row(1, false), row(25, false), row(49, false), row(73)], lastRealAt: NOW - 73 * H }), NOW), 'failed', 'three days without a good run');
assert.equal(statusOf(lim('mls-reconcile'), facts({ rows: [row(55)], lastRealAt: NOW - 55 * H }), NOW), 'late', 'two runs missed outright (killed runs write nothing)');

// ═══ 3. Every scheduled job is either watched or listed as deliberately not watched ═══
const root = process.cwd();   // run from the repo root, like the other script tests
const crons = (JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')).crons as { path: string }[]).map(c => c.path.replace('/api/cron/', ''));
const watched = new Set(JOBS.map(j => j.key));
for (const c of new Set(crons)) assert.ok(watched.has(c) || c in NOT_WATCHED, `scheduled job "${c}" is neither watched nor on the not-watched list`);
for (const k of Object.keys(NOT_WATCHED)) assert.ok(crons.includes(k) && !watched.has(k), `"${k}" is on the not-watched list but is watched or no longer scheduled`);
const sysKeys = JOBS.filter(j => groupOf(j) === 'system').map(j => j.key);
assert.deepEqual([...sysKeys].sort(), Object.keys(CRON_RULES).sort(), 'every system job has a logging rule and the other way round');
for (const k of sysKeys) {
  assert.ok(crons.includes(k), `${k} is watched but not scheduled`);
  assert.ok(fs.readFileSync(path.join(root, 'src/app/api/cron', k, 'route.ts'), 'utf8').includes(`withJobLog('${k}', run)`), `${k} does not sign the job log`);
}
for (const [k, r] of Object.entries(CRON_RULES)) if (r.every && r.every < 60) assert.ok((lim(k).failHours ?? 0) >= 2, `${k} runs many times an hour and needs a tolerance of at least 2 hours (its good runs are logged hourly)`);
assert.equal(new Set(JOBS.map(j => j.key)).size, JOBS.length, 'no duplicate job keys');

// ═══ 4. What the owner is told ═══
const health = (key: string, status: JobHealth['status'], over: Partial<JobHealth> = {}): JobHealth => ({ ...lim(key), runs: [{ ran_at: ago(5), ok: status !== 'failed', summary: 'Stopped by its safety check' }], status, hoursSince: 5, lastReal: null, note: null, lastOkAt: ago(30), firstRowAt: ago(200), ...over });
assert.equal(problemFor(health('mls-sync', 'ok'), NOW), null);
assert.equal(problemFor(health('mls-sync', 'never'), NOW), null);
assert.equal(problemFor(health('mls-sync', 'late'), NOW)!.sentence, `MLS listings refresh has not run since ${fmtWhen(ago(5), NOW)} (it normally runs every 30 minutes).`);
assert.match(problemFor(health('mls-sync', 'late', { runs: [] }), NOW)!.sentence, /has never run since it started being watched/);
assert.equal(problemFor(health('mls-reconcile', 'failed'), NOW)!.sentence, `MLS sold/expired clean-up is failing: Stopped by its safety check. It last worked ${fmtWhen(ago(30), NOW)}.`);
const q = problemFor(health('broker-ingest', 'quiet', { lastReal: { ran_at: ago(100), summary: null } }), NOW)!;
assert.equal(q.sentence, `No new properties came in from broker emails in 4 days (since ${fmtWhen(ago(100), NOW)}), although the job is running. Can be normal over a holiday.`);
assert.equal(fmtWhen('2026-12-01T21:10:00Z', NOW), 'Tue 3:10 PM', 'Central time, plain words');
assert.match(fmtWhen(ago(24 * 9), NOW), /Nov 24/, 'older than a week carries the date');

const prob = (key: string, over: Partial<Problem> = {}): Problem => ({ key, label: key, kind: 'failed', sentence: `${key} is failing.`, since: ago(2), alert: true, ...over });
const many = Array.from({ length: COLLAPSE_AT }, (_, i) => prob(`job${i}`, { kind: 'late', since: ago(i + 1) }));
const collapsed = compose([...many, prob('send-later', { kind: 'stuck' })], NOW);
assert.equal(collapsed.length, 2, 'many jobs stopped at once is one sentence, not one each');
assert.match(collapsed[0].sentence, new RegExp(`^${COLLAPSE_AT} scheduled jobs have stopped running \\(the first since `));
assert.equal(compose(many.slice(1), NOW).length, COLLAPSE_AT - 1, 'below the threshold each is named');

// ═══ 5. When the owner is told ═══
const day = { night: false, isKnown: (k: string) => !k.startsWith('gone') };
const nightO = { ...day, night: true };
const told = (status: string, hoursAgo: number): WatchState => ({ status, alertedAt: NOW - hoursAgo * H });
let r = decideAlerts({}, [prob('mls-sync')], NOW, day);
assert.deepEqual([r.email.length, r.push.length, r.next['mls-sync']], [1, 1, { status: 'error', alertedAt: NOW }], 'new problem by day: email and phone');
r = decideAlerts({}, [prob('mls-sync')], NOW, nightO);
assert.deepEqual([r.email.length, r.push.length, r.next['mls-sync'].status], [1, 0, 'warn'], 'new problem overnight: email now, phone held');
r = decideAlerts({ 'mls-sync': told('warn', 6) }, [prob('mls-sync')], NOW, nightO);
assert.deepEqual([r.email.length, r.push.length, Object.keys(r.next).length], [0, 0, 0], 'still night: nothing more');
r = decideAlerts({ 'mls-sync': told('warn', 6) }, [prob('mls-sync')], NOW, day);
assert.deepEqual([r.email.length, r.push.length, r.next['mls-sync']], [0, 1, { status: 'error', alertedAt: NOW - 6 * H }], 'morning: the held phone alert goes, no second email');
r = decideAlerts({ 'mls-sync': told('error', 23) }, [prob('mls-sync')], NOW, day);
assert.deepEqual([r.email.length, r.push.length, Object.keys(r.next).length], [0, 0, 0], 'no repeat inside 24 hours');
r = decideAlerts({ 'mls-sync': told('error', 24) }, [prob('mls-sync')], NOW, day);
assert.deepEqual([r.email.length, r.push.length, r.next['mls-sync'].alertedAt], [1, 1, NOW], 'one reminder a day while it lasts');
r = decideAlerts({ 'mls-sync': told('error', 5), 'gmail-replies': told('warn', 2) }, [], NOW, day);
assert.deepEqual(r.cleared, [{ key: 'mls-sync', pushed: true }, { key: 'gmail-replies', pushed: false }], 'over: one note, and a phone note only if the phone was alerted');
assert.deepEqual([r.next['mls-sync'].status, r.next['gmail-replies'].status], ['ok', 'ok']);
r = decideAlerts({ 'mls-sync': told('ok', 50) }, [prob('mls-sync')], NOW, day);
assert.equal(r.email.length, 1, 'a problem that comes back is new again');
r = decideAlerts({ 'mls-sync': told('ok', 50) }, [], NOW, day);
assert.deepEqual([r.cleared.length, Object.keys(r.next).length], [0, 0], 'nothing open, nothing owed: silence');
r = decideAlerts({ 'gone-job': told('error', 5) }, [], NOW, day);
assert.deepEqual([r.drop, r.cleared.length], [['gone-job'], 0], 'a job that no longer exists is forgotten without a note');
r = decideAlerts({}, [prob('backup', { alert: false })], NOW, day);
assert.deepEqual([r.email.length, r.push.length], [0, 0], 'the backup has its own alarm: shown on the card, not alerted twice');

// Night is 9 PM to 7 AM Central, winter and summer.
assert.equal(isNight(Date.parse('2026-12-04T03:00:00Z')), true, '9:00 PM CST');
assert.equal(isNight(Date.parse('2026-12-04T02:59:00Z')), false, '8:59 PM CST');
assert.equal(isNight(Date.parse('2026-12-04T12:59:00Z')), true, '6:59 AM CST');
assert.equal(isNight(Date.parse('2026-12-04T13:00:00Z')), false, '7:00 AM CST');
assert.equal(isNight(Date.parse('2026-07-04T12:00:00Z')), false, '7:00 AM CDT');
assert.equal(isNight(Date.parse('2026-07-04T11:59:00Z')), true, '6:59 AM CDT');

// The phone alert: one, short.
assert.equal(pushText([], []), null);
assert.deepEqual(pushText([prob('a')], []), { title: 'CRM: a scheduled job needs a look', body: 'a is failing.' });
assert.equal(pushText([prob('a'), prob('b'), prob('c')], [])!.title, 'CRM: 3 scheduled jobs need a look');
assert.match(pushText([prob('a'), prob('b'), prob('c')], [])!.body, /\(\+2 more, see the email or your dashboard\)$/);
assert.deepEqual(pushText([], ['MLS listings refresh']), { title: 'CRM: back to normal', body: 'MLS listings refresh is working again.' });
assert.ok(pushText([prob('a', { sentence: 'x'.repeat(600) })], [])!.body.length <= 240);

// ═══ The sign-in watch (every 10 minutes) ═══
{
  const waiting = run('login-watch', { ok: true, ready: false });
  assert.ok(waiting?.ok && !waiting.real && /database step/.test(waiting.summary), 'before the database step it signs the log as waiting, not as a failure');
  assert.equal(run('login-watch', { ok: true, ready: false }, { minute: 20 }), null, 'and only once an hour');
  const busy = run('login-watch', { ok: true, ready: true, live: 7, added: 1, ended: 0, noticed: 0, emailed: 0, notices_on: false }, { minute: 40 });
  assert.ok(busy?.ok && busy.real && busy.summary === '7 open sign-ins: 1 new, 0 ended', `a new sign-in is real work and is always logged (${busy?.summary})`);
  assert.equal(run('login-watch', { ok: true, ready: true, live: 7, added: 0, ended: 0, noticed: 0, emailed: 0, notices_on: false }, { minute: 40 }), null, 'a quiet run mid-hour is not logged');
  const quietTop = run('login-watch', { ok: true, ready: true, live: 1, added: 0, ended: 0, noticed: 0, emailed: 0, notices_on: false });
  assert.ok(quietTop?.ok && !quietTop.real && quietTop.summary === '1 open sign-in: 0 new, 0 ended', 'a quiet run at the top of the hour is');
  const silent = run('login-watch', { ok: true, ready: true, live: 3, added: 0, ended: 0, noticed: 1, emailed: 0, notices_on: false }, { minute: 30 });
  assert.ok(silent?.ok && /1 notice noted \(emails are off\)/.test(silent.summary), 'emails off: a notice is noted, and that is not a problem');
  const sent = run('login-watch', { ok: true, ready: true, live: 3, added: 0, ended: 0, noticed: 1, emailed: 2, notices_on: true }, { minute: 30 });
  assert.ok(sent?.ok && /1 notice emailed/.test(sent.summary), 'emails on and sent');
  const unsent = run('login-watch', { ok: true, ready: true, live: 3, added: 0, ended: 0, noticed: 1, emailed: 0, notices_on: true }, { minute: 30 });
  assert.ok(unsent && !unsent.ok && /could not be sent/.test(unsent.summary), 'emails on but nothing went out: that is a problem');
  const broke = run('login-watch', { ok: false, ready: true, error: 'Could not read the sign-in record: boom' }, { status: 500 });
  assert.ok(broke && !broke.ok && /boom/.test(broke.summary), 'a failed read is a failure');

  // The cut-off rule's health check rides along on every run
  const off = run('login-watch', { ok: true, ready: false, gate: 'off' });
  assert.ok(off?.ok && off.summary === 'Waiting for the database step: nothing is recorded yet', 'rule not installed: nothing is said about it, and it is not a problem');
  const onWaiting = run('login-watch', { ok: true, ready: false, gate: 'ok' });
  assert.ok(onWaiting?.ok && /nothing is recorded yet · cut-off rule on$/.test(onWaiting.summary), `rule on, record not yet: both are said (${onWaiting?.summary})`);
  const onQuiet = run('login-watch', { ok: true, ready: true, live: 4, added: 0, ended: 0, noticed: 0, emailed: 0, notices_on: false, gate: 'ok' });
  assert.ok(onQuiet?.ok && onQuiet.summary === '4 open sign-ins: 0 new, 0 ended · cut-off rule on', `rule on and healthy (${onQuiet?.summary})`);
  assert.equal(run('login-watch', { ok: true, ready: true, live: 4, added: 0, ended: 0, noticed: 0, emailed: 0, notices_on: false, gate: 'ok' }, { minute: 40 }), null, 'a healthy rule does not make a quiet run noisy');
  const sick = run('login-watch', { ok: true, ready: true, live: 4, added: 0, ended: 0, noticed: 0, emailed: 0, notices_on: false, gate: 'problem', gate_problem: 'an open sign-in is being refused' }, { minute: 40 });
  assert.ok(sick && !sick.ok && /cuts off a paused or signed-out login has a problem: an open sign-in is being refused/.test(sick.summary), `a sick rule is a failed run, at any minute (${sick?.summary})`);
  const sickWaiting = run('login-watch', { ok: true, ready: false, gate: 'problem', gate_problem: 'crm_mfa_ok() no longer asks about the sign-in: it has been replaced' }, { minute: 20 });
  assert.ok(sickWaiting && !sickWaiting.ok && /has been replaced/.test(sickWaiting.summary), 'and it is reported even while the record is not installed');
  const both = run('login-watch', { ok: true, ready: true, live: 3, added: 0, ended: 0, noticed: 1, emailed: 0, notices_on: true, gate: 'problem', gate_problem: 'x' }, { minute: 30 });
  assert.ok(both && !both.ok && /cuts off/.test(both.summary), 'the rule problem is the one reported when two things are wrong');
}

console.log('job-watch: ok');
