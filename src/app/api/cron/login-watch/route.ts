/**
 * GET /api/cron/login-watch — every 10 minutes.
 *
 * Keeps the sign-in record (supabase/login-security-2026-12.sql) in step with the sign-in system's own list of open sign-ins:
 *
 *   - a sign-in the record has not seen yet is written down (whose, when, what made it);
 *   - a sign-in that is gone is marked ended;
 *   - a sign-in worth telling someone about gets its notice: the CRM was opened on a device that login had not used before,
 *     or the login was used and 20 minutes later the CRM itself still had not opened on it (a script or another program).
 *
 * The notice is always written to the record. Whether an email also goes out is LOGIN_NOTICES_ON (lib/login-sessions.ts), which
 * is OFF: the watch runs silently first. When it is on, the person and the account owner each get one short email, once.
 * A notice noted while the emails were off is never emailed later.
 *
 * It also asks the cut-off rule's own health check (supabase/login-cutoff-2026-12.sql; independent of the record) and reports a
 * problem with it as a failed run, so a rule that has quietly stopped working shows on System health within the hour.
 *
 * Until the database step has been run there is nothing to read and this answers { ready: false }.
 * ?dry=1 works everything out and writes and sends nothing. Secured with CRON_SECRET.
 */
import { NextRequest, NextResponse } from 'next/server';
import { safeEqual } from '@/lib/secret-compare';
import { adminClient } from '@/lib/supabase-admin';
import { withJobLog } from '@/lib/cron-log';
import { deviceLabel, noticeWords, signInNotice, type SignInNotice } from '@/lib/login-rules';
import { LOGIN_NOTICES_ON, RECORD, listAuthSessions, loginGateState, notReady } from '@/lib/login-sessions';
import { centralStamp, sendAccountNotice } from '@/lib/account-notice';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Row = {
  session_id: string; user_id: string; signed_in_at: string; baseline: boolean; program_label: string | null; device_label: string | null;
  checked_in_at: string | null; new_device: boolean | null; ended_at: string | null; notice: string | null;
};
const COLS = 'session_id, user_id, signed_in_at, baseline, program_label, device_label, checked_in_at, new_device, ended_at, notice';
/** A sign-in that ended is still looked at for this long, so one that came and went quickly can still get its notice. */
const LOOK_BACK_MS = 2 * 86_400_000;

async function run(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeEqual(req.headers.get('authorization'), `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dry = req.nextUrl.searchParams.get('dry') === '1';
  const db = adminClient();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const gate = await loginGateState(db);   // read-only: runs on a dry run too

  // The record FIRST, the live list SECOND. A sign-in that begins between the two reads is then "live, not recorded yet" (it is
  // written down below, harmlessly), never "recorded, not live" (which would wrongly mark a brand-new sign-in as ended).
  const { data: recorded, error } = await db.from(RECORD).select(COLS)
    .or(`ended_at.is.null,signed_in_at.gte.${new Date(nowMs - LOOK_BACK_MS).toISOString()}`).limit(5000);
  if (error) {
    if (notReady(error)) return NextResponse.json({ ok: true, ready: false, ...gate });
    return NextResponse.json({ ok: false, error: `Could not read the sign-in record: ${error.message}`, ...gate }, { status: 500 });
  }
  const live = await listAuthSessions(db);
  if (!live.ready) return NextResponse.json({ ok: true, ready: false, ...gate });
  if ('error' in live) return NextResponse.json({ ok: false, error: `Could not read the open sign-ins: ${live.error}`, ...gate }, { status: 500 });

  const rows = new Map((recorded ?? []).map(r => [r.session_id as string, r as Row]));
  const liveById = new Map(live.sessions.map(s => [s.session_id, s]));
  const problems: string[] = [];

  // 1. New sign-ins.
  const fresh = live.sessions.filter(s => !rows.has(s.session_id)).map(s => ({
    session_id: s.session_id, user_id: s.user_id, signed_in_at: s.created_at, baseline: false, program_label: deviceLabel(s.user_agent),
  }));
  if (fresh.length && !dry) {
    // ignoreDuplicates: the CRM's own check-in may have written the row a moment ago, with more in it than this has.
    const { error: e } = await db.from(RECORD).upsert(fresh, { onConflict: 'session_id', ignoreDuplicates: true });
    if (e) problems.push(`new sign-ins: ${e.message}`);
  }
  for (const f of fresh) rows.set(f.session_id, { ...f, device_label: null, checked_in_at: null, new_device: null, ended_at: null, notice: null });

  // 2. Sign-ins that are gone.
  const gone = [...rows.values()].filter(r => !r.ended_at && !liveById.has(r.session_id));
  if (gone.length && !dry) {
    const { error: e } = await db.from(RECORD).update({ ended_at: now }).in('session_id', gone.map(r => r.session_id)).is('ended_at', null);
    if (e) problems.push(`ended sign-ins: ${e.message}`);
  }

  // 3. Sign-ins from before recording began have no "what made it" yet: fill it in from the live list.
  const unnamed = [...rows.values()].filter(r => !r.program_label && liveById.has(r.session_id));
  if (!dry) for (const r of unnamed.slice(0, 50)) {
    const { error: e } = await db.from(RECORD).update({ program_label: deviceLabel(liveById.get(r.session_id)!.user_agent) }).eq('session_id', r.session_id).is('program_label', null);
    if (e) { problems.push(`naming: ${e.message}`); break; }
  }

  // 4. Notices. A sign-in written down a moment ago by this run is too young for one, so only rows the record already held.
  const due: { row: Row; kind: SignInNotice }[] = [];
  for (const r of recorded ?? []) {
    const row = r as Row;
    if (row.notice) continue;
    const kind = signInNotice({ baseline: row.baseline, signedInAt: row.signed_in_at, checkedInAt: row.checked_in_at, newDevice: row.new_device }, nowMs);
    if (kind) due.push({ row, kind });
  }
  let emailed = 0;
  if (!dry) for (const { row, kind } of due.slice(0, 25)) {
    // Claim it first (only if nobody else has), so two overlapping runs can never both send.
    const { data: claimed, error: e } = await db.from(RECORD).update({ notice: kind, notice_at: now }).eq('session_id', row.session_id).is('notice', null).select('session_id');
    if (e) { problems.push(`notice: ${e.message}`); break; }
    if (!claimed?.length || !LOGIN_NOTICES_ON) continue;
    const sent = await sendNotice(db, row, kind);
    if (sent) { emailed += sent; await db.from(RECORD).update({ notified_at: new Date().toISOString() }).eq('session_id', row.session_id); }
  }

  const body = {
    ok: problems.length === 0, ready: true, dry,
    live: live.sessions.length, added: fresh.length, ended: gone.length, noticed: due.length, emailed, notices_on: LOGIN_NOTICES_ON, ...gate,
    ...(problems.length ? { error: problems.join(' · ').slice(0, 300) } : {}),
  };
  return NextResponse.json(body, { status: problems.length ? 500 : 200 });
}

/** One short email to the person, and one to each account owner who is not that person. Returns how many were sent. */
async function sendNotice(db: ReturnType<typeof adminClient>, row: Row, kind: SignInNotice): Promise<number> {
  try {
    const { data: who } = await db.auth.admin.getUserById(row.user_id);
    const email = who?.user?.email ?? '';
    if (!email) return 0;
    const a = {
      email,
      device: (kind === 'new_device' ? row.device_label : row.program_label) || 'an unknown device',
      when: centralStamp(new Date(row.checked_in_at ?? row.signed_in_at)),
    };
    let n = 0;
    const own = noticeWords(kind, { ...a, forOwner: false });
    if (await sendAccountNotice(email, own.subject, own.paragraphs)) n++;
    const { data: owners } = await db.from('crm_profiles').select('id, email').eq('role', 'super_admin');
    for (const o of owners ?? []) {
      if (!o.email || o.id === row.user_id) continue;
      const w = noticeWords(kind, { ...a, forOwner: true });
      if (await sendAccountNotice(o.email as string, w.subject, w.paragraphs)) n++;
    }
    return n;
  } catch (e) { console.error('[login-watch] notice', e); return 0; }
}

export const GET = withJobLog('login-watch', run);
